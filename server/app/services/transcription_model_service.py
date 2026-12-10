"""Local TrOCR inference for handwritten manuscript lines."""
import os
import unicodedata
from pathlib import Path

import numpy as np
import torch
from PIL import Image, ImageDraw
from transformers import TrOCRProcessor, VisionEncoderDecoderModel


MODEL_DIR = Path(os.getenv(
    "TROCR_MODEL_DIR",
    Path(__file__).resolve().parents[2] / "ai_models" / "transcription",
))


def _crop_polygon(image, polygon):
    points = np.asarray(polygon, dtype=np.float32)
    points[:, 0] = np.clip(points[:, 0], 0, image.width - 1)
    points[:, 1] = np.clip(points[:, 1], 0, image.height - 1)

    if len(points) == 4:
        center = points.mean(axis=0)
        points = points[
            np.argsort(
                np.arctan2(points[:, 1] - center[1], points[:, 0] - center[0])
            )
        ]
        points = np.roll(points, -np.argmin(points.sum(axis=1)), axis=0)
        if points[1, 0] < points[-1, 0]:
            points = points[[0, 3, 2, 1]]

        top_left, top_right, bottom_right, bottom_left = points
        width = int(max(
            np.linalg.norm(top_right - top_left),
            np.linalg.norm(bottom_right - bottom_left),
        ))
        height = int(max(
            np.linalg.norm(bottom_left - top_left),
            np.linalg.norm(bottom_right - top_right),
        ))
        if width > 1 and height > 1:
            quad = np.asarray(
                [top_left, bottom_left, bottom_right, top_right]
            ).flatten()
            return image.transform(
                (width, height),
                Image.Transform.QUAD,
                data=tuple(quad),
                resample=Image.Resampling.BICUBIC,
            )

    left = max(0, int(np.floor(points[:, 0].min())))
    top = max(0, int(np.floor(points[:, 1].min())))
    right = min(image.width, int(np.ceil(points[:, 0].max())) + 1)
    bottom = min(image.height, int(np.ceil(points[:, 1].max())) + 1)
    if right <= left or bottom <= top:
        raise ValueError("Polygon tidak mencakup area gambar yang valid.")

    mask = Image.new("L", image.size, 0)
    ImageDraw.Draw(mask).polygon(
        [(float(x), float(y)) for x, y in points],
        fill=255,
    )
    crop = image.crop((left, top, right, bottom)).convert("RGB")
    crop_mask = mask.crop((left, top, right, bottom))
    line_image = Image.new("RGB", crop.size, "white")
    line_image.paste(crop, (0, 0), crop_mask)
    return line_image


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
            _crop_polygon(image, region["polygon"])
            for region in regions
        ]
        texts = self.predict_batch(line_images)
        return [
            {"id": region["id"], "text": text}
            for region, text in zip(regions, texts)
        ]
