import unittest
from io import BytesIO
from unittest.mock import patch

from flask import Flask
from flask_jwt_extended import JWTManager, create_access_token
from PIL import Image

from app.routes import manuscript


class FakeSegmentationService:
    def predict(self, image_path):
        return (
            [{"line_order": 1, "polygon": [[1, 2], [3, 2], [3, 4], [1, 4]]}],
            Image.new("RGB", (4, 4), "white"),
        )


class ManuscriptSegmentationEndpointTests(unittest.TestCase):
    def setUp(self):
        self.original_service = manuscript._ai_service
        manuscript._ai_service = FakeSegmentationService()

        app = Flask(__name__)
        app.config.update(
            TESTING=True,
            JWT_SECRET_KEY="test-secret-for-segmentation-tests",
        )
        JWTManager(app)
        app.register_blueprint(manuscript.manuscript_bp, url_prefix="/api")
        self.client = app.test_client()
        with app.app_context():
            self.token = create_access_token(identity="test-user")

    def tearDown(self):
        manuscript._ai_service = self.original_service

    def test_returns_segmentation_execution_time_ms(self):
        image_buffer = BytesIO()
        Image.new("RGB", (4, 4), "white").save(image_buffer, format="PNG")
        image_buffer.seek(0)

        with patch(
            "app.routes.manuscript.time.perf_counter",
            side_effect=[1.0, 1.075],
        ):
            response = self.client.post(
                "/api/manuscripts/ai-process",
                data={"file": (image_buffer, "page.png")},
                headers={"Authorization": f"Bearer {self.token}"},
                content_type="multipart/form-data",
            )

        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.get_json()["execution_time_ms"], 75.0)
        self.assertEqual(response.get_json()["lines"][0]["line_order"], 1)


if __name__ == "__main__":
    unittest.main()
