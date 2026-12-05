"""The CUDA stack shared by the study and its read-only inference service."""
import modal

REVISION = '36ad68b999560f56b57ef16a22180f8cb83c6d77'
VOLUME = 'residue-clairic-study-v1'


def flash_image():
    return (
        modal.Image.from_registry('nvidia/cuda:13.0.2-cudnn-devel-ubuntu24.04', add_python='3.12')
        .uv_pip_install('torch==2.13.0', 'transformers==5.10.2', 'accelerate>=1.13.0,<2',
                        'huggingface_hub>=1.18,<2', 'safetensors>=0.8,<1', 'einops', 'tomlkit')
        .env({'HF_HUB_OFFLINE': '1', 'TOKENIZERS_PARALLELISM': 'false',
              'PYTHONUNBUFFERED': '1', 'PYTORCH_ALLOC_CONF': 'expandable_segments:True'})
    )
