"""Question-conditioned position, endpoint and answer-shape readout for frozen Flash features."""

from __future__ import annotations

import math
from dataclasses import dataclass, field

import numpy as np
import torch
from torch import nn
from torch.nn import functional as F
from torch.nn.utils.rnn import pad_sequence

from .refine_cache import FeatureSpec
from .visual_decode import best_interval

READOUT = "flash-bidirectional-endpoints-v1"


def form_names(count):
    if count == 4:
        return ("single_site", "multiple_singletons", "single_interval", "multiple_intervals")
    if count == 3:
        return ("single_site", "multiple_singletons", "intervals")
    raise ValueError("invalid number of answer-form logits")


@dataclass(frozen=True)
class Decoder:
    coverage_threshold: float = 0.0   # in log-odds
    open_cost: float = 1.25
    point_threshold: float = -1.0    # evidence floor, including for a single site
    edge_weight: float = 0.7

    def __post_init__(self):
        if not all(math.isfinite(x) for x in vars(self).values()) or self.edge_weight < 0:
            raise ValueError("invalid decoder settings")


# A small preregistered development grid shared by every epoch/trial.
DECODERS = (Decoder(), Decoder(-0.7, 0.75, -1.75), Decoder(0.7, 2.0, -0.25),
            Decoder(0.0, 2.25, -0.5))
POINT_SET_DECODERS = tuple(Decoder(d.coverage_threshold, d.open_cost, floor, d.edge_weight)
                           for d, floor in zip(DECODERS, (-1.5, -3.0, -0.5, -2.0)))


@dataclass(frozen=True)
class RefineConfig:
    architecture: str = READOUT
    features: FeatureSpec = field(default_factory=FeatureSpec)
    width: int = 128
    blocks: int = 5
    dropout: float = 0.12
    decoder: Decoder = field(default_factory=Decoder)
    study_snapshot: str = ""
    train_sha256: str = ""
    iteration_sha256: str = ""
    structured: bool = False
    point_sets: bool = False

    def __post_init__(self):
        if (self.architecture != READOUT or not 8 <= self.width <= 512 or not 1 <= self.blocks <= 7
                or not 0 <= self.dropout < 1):
            raise ValueError("unsupported readout architecture or settings")

    @classmethod
    def unpack(cls, values):
        return cls(**{**values, "features": FeatureSpec(**values["features"]),
                      "decoder": Decoder(**values["decoder"])})


class LocalBlock(nn.Module):
    def __init__(self, width, dilation, dropout):
        super().__init__()
        self.norm = nn.LayerNorm(width)
        self.context = nn.Conv1d(width, width, kernel_size=5, padding=2 * dilation,
                                 dilation=dilation, groups=width)
        self.mix = nn.Linear(width, 2 * width)
        self.question = nn.Linear(width, 2 * width, bias=False)
        self.out = nn.Sequential(nn.Linear(width, width), nn.Dropout(dropout))

    def forward(self, residues, question, valid):
        inputs = (self.norm(residues) * valid).transpose(1, 2)
        context = self.context(inputs).transpose(1, 2)
        value, gate = (self.mix(context) + self.question(question)[:, None]).chunk(2, dim=-1)
        return (residues + self.out(F.gelu(value) * gate.sigmoid())) * valid


def letter_ids(sequence):
    encoded = sequence.upper().encode("ascii")
    return torch.tensor([x - 64 for x in encoded], dtype=torch.long)


def inputs(residues, questions, letters, device):
    # No accessions, row metadata, gold, family, or source arguments at this boundary.
    lengths = torch.tensor([len(x) for x in letters], dtype=torch.long, device=device)
    return (pad_sequence(residues, batch_first=True).to(device), torch.stack(questions).to(device),
            pad_sequence(letters, batch_first=True).to(device), lengths)


def coordinates(position, lengths):
    # Features of the input coordinate system. Distinguish termini and short spans
    # without imposing a feature-specific positional rule.
    pos = position.float()
    last = lengths[:, None].float()
    distance = (last - 1 - pos).clamp_min(0)
    ratio = pos / (last - 1).clamp_min(1)
    return torch.stack((ratio, 1 - ratio, torch.log1p(pos.expand_as(ratio)) / 7,
                        torch.log1p(distance) / 7, torch.log1p(last).expand_as(ratio) / 7,
                        torch.exp(-pos.expand_as(ratio) / 16), torch.exp(-distance / 16)), dim=-1)


class ResidueReadout(nn.Module):
    def __init__(self, config):
        super().__init__()
        w, h = config.width, config.features.hidden
        self.residue = nn.Linear(2 * h, w, bias=False)
        self.question = nn.Sequential(nn.Linear(h, w, bias=False), nn.LayerNorm(w), nn.GELU(),
                                      nn.Linear(w, w), nn.LayerNorm(w))
        self.letters = nn.Embedding(27, w, padding_idx=0)
        self.position = nn.Sequential(nn.Linear(7, w), nn.GELU(), nn.Linear(w, w))
        self.condition = nn.Linear(w, 2 * w)
        self.stem = nn.LayerNorm(w)
        self.blocks = nn.ModuleList(LocalBlock(w, 2 ** i, config.dropout) for i in range(config.blocks))
        self.final = nn.LayerNorm(w)
        self.token = nn.Sequential(nn.Linear(w, w), nn.GELU(), nn.Dropout(config.dropout), nn.Linear(w, 4))
        # This auxiliary vocabulary consists of the input alphabet only. Its
        # question-dependent weights are learned entirely from training examples.
        self.point_letters = nn.Linear(w, 26) if config.point_sets else None
        self.attend = nn.Linear(w, 1)
        self.global_output = nn.Sequential(nn.Linear(3 * w, w), nn.GELU(), nn.Dropout(config.dropout),
                                           nn.Linear(w, 5 if config.structured else 4))

    def forward(self, residue_features, question_features, letters, lengths):
        position = torch.arange(letters.shape[1], device=letters.device)[None]
        mask = position < lengths[:, None]
        valid = mask.unsqueeze(-1)
        # Cached BF16 activations have bounded magnitude. CPU fixtures use FP32
        # projections. CUDA uses BF16 matmuls and FP32 weights/optimizer/loss.
        if residue_features.device.type != "cuda":
            residue_features = residue_features.float()
            question_features = question_features.float()
        query = self.question(question_features)
        scale, bias = self.condition(query).chunk(2, dim=-1)
        features = self.residue(residue_features) + 0.2 * self.letters(letters) + self.position(coordinates(position, lengths))
        features = self.stem(features) * (1 + scale.tanh()[:, None]) + bias[:, None]
        features = features * valid
        for block in self.blocks:
            features = block(features, query, valid)
        features = self.final(features) * valid
        weights = self.attend(features).squeeze(-1).float().masked_fill(~mask, -1e4).softmax(-1)
        pooled = (features * weights[:, :, None]).sum(1)
        mean = features.sum(1) / lengths[:, None]
        global_scores = self.global_output(torch.cat((query, pooled, mean), dim=-1)).float()
        tokens = self.token(features).float()
        output = (tokens, global_scores[:, :-1], global_scores[:, -1], mask)
        if self.point_letters is None:
            return output
        letter_scores = self.point_letters(query).float()
        letter_indices = (letters - 1).clamp_min(0)
        compatibility = letter_scores.gather(1, letter_indices)
        tokens = torch.cat((tokens[:, :, :3], tokens[:, :, 3:] + compatibility[:, :, None]), dim=-1)
        return (tokens, *output[1:], (letter_scores, letter_indices))


def forward(net, packed):
    device = packed[0].device
    with torch.autocast(device_type=device.type, dtype=torch.bfloat16, enabled=device.type == "cuda"):
        return net(*packed)


def targets(length, spans, *, structured=False):
    labels = torch.zeros((length, 4), dtype=torch.float32)
    for a, b in spans:
        labels[a - 1:b, 0] = 1
        labels[a - 1, 1] = labels[b - 1, 2] = 1
        if a == b:
            labels[a - 1, 3] = 1
    points = bool(spans) and all(a == b for a, b in spans)
    shape = (0 if len(spans) == 1 else 1) if points else 2
    if structured and not points and len(spans) > 1:
        shape = 3
    return labels, shape if spans else -1, math.log1p(len(spans))


def single_interval_loss(logits, y, mask, form):
    """Log-likelihood over null and every ordered start/end pair, in linear space/time."""
    lengths = mask.sum(1)
    # A sum of length-many occupancy logits should not swamp the two endpoint scores.
    # The same length scaling and reference decoder are used in single_interval().
    weight = (3.0 / lengths.float().sqrt()).clamp_max(1.0)
    d = DECODERS[0]
    coverage = (logits[:, :, 0] - d.coverage_threshold) * weight[:, None] * mask
    prefix = F.pad(coverage.cumsum(1), (1, 0))
    starts = (d.edge_weight * logits[:, :, 1] - prefix[:, :-1]).masked_fill(~mask, -1e4)
    ends = (d.edge_weight * logits[:, :, 2] + prefix[:, 1:] - d.open_cost).masked_fill(~mask, -1e4)
    log_partition = torch.logsumexp(torch.logcumsumexp(starts, 1) + ends, dim=1)
    log_partition = torch.logaddexp(log_partition, torch.zeros_like(log_partition))
    edge_score = (logits[:, :, 1:3] * y[:, :, 1:3]).sum((1, 2))
    gold_score = (coverage * y[:, :, 0]).sum(1) + d.edge_weight * edge_score - d.open_cost
    active = form == 2
    nll = (log_partition - gold_score) / torch.log1p(lengths)
    return (nll * active).sum() / active.sum().clamp_min(1)


def loss_for_batch(output, supervision, *, rank_weight=0.35):
    logits, shapes, counts, mask = output[:4]
    device = logits.device
    y = pad_sequence([t[0] for t in supervision], batch_first=True).to(device)
    shape = torch.tensor([t[1] for t in supervision], device=device)
    n_spans = logits.new_tensor([t[2] for t in supervision])
    valid = mask[:, :, None]
    positives = y.sum(1)
    negatives = valid.sum(1) - positives
    weight = ((negatives + 1) / (positives + 1)).sqrt().clamp(1, 40)
    element_weights = valid * (1 + y * (weight[:, None] - 1))
    bce = F.binary_cross_entropy_with_logits(logits, y, reduction="none") * element_weights
    bce = (bce.sum(1) / element_weights.sum(1).clamp_min(1)).mean(0)
    occupied = logits[:, :, 0].sigmoid() * mask
    dice = 1 - (2 * (occupied * y[:, :, 0]).sum(1) + 1) / (occupied.sum(1) + positives[:, 0] + 1)
    # Multi-positive listwise ranking gives rare endpoints direct competition with
    # high-scoring incorrect positions. Absent channels supply no fabricated targets.
    log_prob = logits[:, :, 1:].masked_fill(~valid, -1e4).log_softmax(1)
    ranking = -(log_prob * y[:, :, 1:]).sum(1) / positives[:, 1:].clamp_min(1)
    has_site = positives[:, 1:] > 0
    ranking = (ranking * has_site).sum(0) / has_site.sum(0).clamp_min(1)
    present = shape >= 0
    form_loss = F.cross_entropy(shapes, shape.clamp_min(0), reduction="none")
    form_loss = (form_loss * present).sum() / present.sum().clamp_min(1)
    count_loss = F.smooth_l1_loss(counts, n_spans)
    structured = single_interval_loss(logits, y, mask, shape) if shapes.shape[1] == 4 else 0.0
    set_loss = 0.0
    if len(output) == 5:
        letter_scores, letter_indices = output[4]
        point_targets = y[:, :, 3]
        letter_nll = -letter_scores.log_softmax(1).gather(1, letter_indices)
        letter_loss = (letter_nll * point_targets).sum(1) / positives[:, 3].clamp_min(1)
        has_point = positives[:, 3] > 0
        letter_loss = (letter_loss * has_point).sum() / has_point.sum().clamp_min(1)
        point_form = (shape == 0) | (shape == 1)
        expected_count = (logits[:, :, 3].sigmoid() * mask).sum(1)
        size_loss = F.smooth_l1_loss(expected_count.log1p(), n_spans, reduction="none")
        size_loss = (size_loss * point_form).sum() / point_form.sum().clamp_min(1)
        set_loss = 0.35 * letter_loss + 0.65 * size_loss
    return (bce[0] + 0.7 * dice.mean() + 0.45 * (bce[1] + bce[2]) + 0.5 * bce[3]
            + rank_weight * (0.4 * ranking[0] + 0.4 * ranking[1] + ranking[2])
            + 0.45 * form_loss + 0.18 * count_loss + 0.65 * structured + set_loss)


def interval_path(logits, decoder):
    """Maximum-score disjoint interval set, with adjacent intervals allowed. O(length)."""
    occupancy = logits[:, 0] - decoder.coverage_threshold
    start = logits[:, 1] * decoder.edge_weight - decoder.open_cost
    end = logits[:, 2] * decoder.edge_weight
    starts, closes = bytearray(len(logits)), bytearray(len(logits))
    closed_score, open_score = 0.0, -math.inf
    for i, (coverage, first, last) in enumerate(zip(occupancy.tolist(), start.tolist(), end.tolist())):
        proposal = closed_score + first
        starts[i] = proposal > open_score
        open_score = max(proposal, open_score) + coverage
        proposal = open_score + last
        closes[i] = proposal > closed_score
        closed_score = max(proposal, closed_score)
    spans = []
    stop = None
    for i in range(len(logits) - 1, -1, -1):
        if stop is None and closes[i]:
            stop = i + 1
        if stop is not None and starts[i]:
            spans.append((i + 1, stop))
            stop = None
    return spans[::-1]


def single_interval(logits, decoder):
    """Exact best individual interval or empty; every start must precede its end."""
    score, span = best_interval(logits, decoder)
    return [span] if score > 0 else []


def decode(logits, shape_scores, count, decoder, *, point_sets=False):
    logits = np.asarray(logits, dtype=np.float32)
    shape_scores = np.asarray(shape_scores, dtype=np.float32)
    if (logits.ndim != 2 or logits.shape[1] != 4 or not len(logits) or shape_scores.shape not in ((3,), (4,))
            or not np.isfinite(logits).all() or not np.isfinite(shape_scores).all() or not math.isfinite(count)):
        raise ValueError("invalid/nonfinite residue readout")
    form = int(shape_scores.argmax())
    if form == 2 and len(shape_scores) == 4:
        return single_interval(logits, decoder)
    if form >= 2:
        return interval_path(logits, decoder)
    # No compulsory top-1. Weak evidence returns null even for a predicted single-site
    # question. The study has positive annotations only, so specificity is unmeasured.
    scores = logits[:, 3]
    eligible = np.flatnonzero(scores > decoder.point_threshold)
    if not len(eligible):
        return []
    log_count = min(max(count, 0), math.log1p(len(scores)))
    if point_sets:
        # A hard single-site class prediction otherwise suppresses all subsequent
        # strong points. Combine trained per-residue set mass and global count.
        mass = np.sum(1.0 / (1.0 + np.exp(-np.clip(scores, -40, 40))), dtype=np.float64)
        n = max(1, round(math.expm1((2 * math.log1p(mass) + log_count) / 3)))
    else:
        n = 1 if form == 0 else max(1, round(math.expm1(log_count)))
    take = eligible[np.argsort(-scores[eligible], kind="stable")[:n]]
    return [(int(i) + 1, int(i) + 1) for i in np.sort(take)]
