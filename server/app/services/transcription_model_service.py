"""Local TrOCR inference for handwritten manuscript lines."""
import os
import unicodedata
from pathlib import Path

import torch
from PIL import Image
from transformers import TrOCRProcessor, VisionEncoderDecoderModel

from app.services.image_crop_service import crop_polygon


MODEL_DIR = Path(os.getenv(
    "TROCR_MODEL_DIR",
    Path(__file__).resolve().parents[2] / "ai_models" / "transcription",
))


class TranscriptionModelService:
    def __init__(self):
        if not (MODEL_DIR / "model.safetensors").is_file():
            raise FileNotFoundError(f"TrOCR model is missing: {MODEL_DIR}")
        self.device = torch.device("cuda" if torch.cuda.is_available() else "cpu")
        self.processor = TrOCRProcessor.from_pretrained(str(MODEL_DIR), local_files_only=True)
        self.model = VisionEncoderDecoderModel.from_pretrained(
            str(MODEL_DIR), local_files_only=True, use_safetensors=True
        ).to(self.device)
        self.model.eval()
        # Keep special tokens consistent with the packaged model metadata.
        self.model.config.decoder_start_token_id = 2
        self.model.config.pad_token_id = 1
        self.model.config.eos_token_id = 2
        self.model.generation_config.decoder_start_token_id = 2
        self.model.generation_config.pad_token_id = 1
        self.model.generation_config.eos_token_id = 2

    def predict(self, image):
        return self.predict_batch([image])[0]

    def predict_batch(self, images):
        if not images:
            return []

        images = [image.convert("RGB") for image in images]
        texts = []
        batch_size = 4
        for offset in range(0, len(images), batch_size):
            batch = images[offset:offset + batch_size]
            pixel_values = self.processor(
                images=batch,
                return_tensors="pt",
            ).pixel_values
            with torch.inference_mode():
                generated = self.model.generate(
                    pixel_values.to(self.device), max_length=128, num_beams=1
                )
            batch_texts = self.processor.batch_decode(
                generated,
                skip_special_tokens=True,
            )
            if len(batch_texts) != len(batch):
                raise RuntimeError(
                    "Jumlah hasil transkripsi tidak sesuai dengan jumlah baris."
                )
            texts.extend(batch_texts)
        return [
            unicodedata.normalize("NFC", " ".join(text.split()))
            for text in texts
        ]

    def predict_regions(self, image, regions):
        line_images = [
            crop_polygon(image, region["polygon"])
            for region in regions
        ]
        texts = self.predict_batch(line_images)
        return [
            {"id": region["id"], "text": text}
            for region, text in zip(regions, texts)
        ]
