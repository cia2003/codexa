import json
import unittest
from io import BytesIO
from types import SimpleNamespace
from unittest.mock import patch

from flask import Flask
from flask_jwt_extended import JWTManager, create_access_token
from PIL import Image

from app.routes import transcription
from app.services.transcription_model_service import TranscriptionModelService


class FakePixelValues:
    def to(self, device):
        return self


class FakeProcessor:
    def __init__(self):
        self.images = []
        self.batch_sizes = []
        self.decoded_count = 0

    def __call__(self, images, return_tensors):
        self.images = images
        self.batch_sizes.append(len(images))
        return SimpleNamespace(pixel_values=FakePixelValues())

    def batch_decode(self, generated, skip_special_tokens):
        texts = [
            f" line {index + 1}\n text "
            for index in range(
                self.decoded_count,
                self.decoded_count + len(generated),
            )
        ]
        self.decoded_count += len(generated)
        return texts


class FakeModel:
    def __init__(self, processor):
        self.processor = processor

    def generate(self, pixel_values, max_length, num_beams):
        return list(range(len(self.processor.images)))


class TranscriptionRegionEndpointTests(unittest.TestCase):
    def setUp(self):
        self.original_service = transcription._model_service
        self.processor = FakeProcessor()
        self.service = TranscriptionModelService.__new__(TranscriptionModelService)
        self.service.processor = self.processor
        self.service.model = FakeModel(self.processor)
        self.service.device = "cpu"
        transcription._model_service = self.service

        app = Flask(__name__)
        app.config.update(
            TESTING=True,
            JWT_SECRET_KEY="test-secret-for-transcription-tests",
        )
        JWTManager(app)
        app.register_blueprint(transcription.transcription_bp, url_prefix="/api")
        self.client = app.test_client()
        with app.app_context():
            self.token = create_access_token(identity="test-user")

    def tearDown(self):
        transcription._model_service = self.original_service

    def _post_regions(self, regions):
        image_buffer = BytesIO()
        Image.new("RGB", (120, 80), "white").save(image_buffer, format="PNG")
        image_buffer.seek(0)
        return self.client.post(
            "/api/transcription/predict-regions",
            data={
                "file": (image_buffer, "page.png"),
                "segments": json.dumps(regions),
            },
            headers={"Authorization": f"Bearer {self.token}"},
            content_type="multipart/form-data",
        )

    def test_transcribes_each_supplied_polygon_without_running_segmentation(self):
        with patch(
            "app.routes.transcription.time.perf_counter",
            side_effect=[1.0, 1.125],
        ):
            response = self._post_regions([
                {
                    "id": "line-1",
                    "polygon": [[10, 10], [90, 12], [88, 30], [8, 28]],
                },
                {
                    "id": "line-2",
                    "polygon": [[12, 42], [95, 40], [96, 58], [13, 60]],
                },
            ])

        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.get_json(), {
            "lines": [
                {"id": "line-1", "text": "line 1 text"},
                {"id": "line-2", "text": "line 2 text"},
            ],
            "execution_time_ms": 125.0,
        })
        self.assertEqual(len(self.processor.images), 2)
        self.assertNotEqual(
            self.processor.images[0].size,
            self.processor.images[1].size,
        )

    def test_batches_large_region_lists_without_reordering_text(self):
        images = [Image.new("RGB", (20 + index, 10), "white") for index in range(5)]

        texts = self.service.predict_batch(images)

        self.assertEqual(texts, [f"line {index + 1} text" for index in range(5)])
        self.assertEqual(self.processor.batch_sizes, [4, 1])

    def test_single_line_predict_keeps_returning_one_string(self):
        text = self.service.predict(Image.new("RGB", (40, 20), "white"))

        self.assertEqual(text, "line 1 text")

    def test_rejects_invalid_polygon_coordinates(self):
        response = self._post_regions([
            {"id": "line-1", "polygon": [[10, 10], [float("nan"), 20], [10, 30]]},
        ])

        self.assertEqual(response.status_code, 400)
        self.assertEqual(self.processor.images, [])


if __name__ == "__main__":
    unittest.main()
