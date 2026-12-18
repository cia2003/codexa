"""Local manuscript line segmentation using YOLO OBB."""
import os

import numpy as np
from PIL import Image, ImageDraw
from ultralytics import YOLO


YOLO_CHECKPOINT = os.getenv(
    "YOLO_OBB_CHECKPOINT",
    os.path.abspath(os.path.join(os.path.dirname(__file__), "../../ai_models/segmentation/best.pt")),
)


def _sort_key(points):
    points = np.asarray(points, dtype=float)
    return (float(points[:, 1].mean()), float(points[:, 0].mean()))


class ManuscriptAIService:
    def __init__(self):
        if not os.path.isfile(YOLO_CHECKPOINT):
            raise FileNotFoundError(
                f"YOLO checkpoint is missing: {YOLO_CHECKPOINT}. Set YOLO_OBB_CHECKPOINT to your best.pt."
            )
        self.detector = YOLO(YOLO_CHECKPOINT)

    def predict(self, image_path):
        image = Image.open(image_path).convert("RGB")
        predictions = self.detector.predict(source=image, verbose=False)
        polygons = []
        for result in predictions:
            if result.obb is None or result.obb.xyxyxyxy is None:
                continue
            detections = result.obb.xyxyxyxy.cpu().numpy()
            confidences = (
                result.obb.conf.cpu().numpy()
                if result.obb.conf is not None
                else np.ones(len(detections), dtype=float)
            )
            for polygon, confidence in zip(detections, confidences):
                clipped = np.clip(
                    polygon.reshape(4, 2),
                    [0, 0],
                    [image.width - 1, image.height - 1],
                )
                polygons.append((clipped, float(confidence)))
        polygons.sort(key=lambda detection: _sort_key(detection[0]))

        annotated = image.copy()
        draw = ImageDraw.Draw(annotated)
        rows = []
        for index, (polygon, confidence) in enumerate(polygons, 1):
            points = [(float(x), float(y)) for x, y in polygon]
            color = (
                (79, 122, 46) if confidence >= 0.8
                else (234, 179, 8) if confidence >= 0.5
                else (220, 38, 38)
            )
            draw.polygon(points, outline=color, width=max(2, image.width // 500))
            rows.append({
                "line_order": index,
                "polygon": [[x, y] for x, y in points],
                "confidence": confidence,
            })
        return rows, annotated
