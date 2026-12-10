import base64
import io
import os
import tempfile
import time

from flask import Blueprint, request, jsonify

from flask_jwt_extended import (
    jwt_required,
    get_jwt_identity
)

from app.services.upload_service import upload_manuscript


_ai_service = None


manuscript_bp = Blueprint(
    "manuscript",
    __name__
)


@manuscript_bp.route(
    "/manuscripts/upload",
    methods=["POST"]
)
@jwt_required()
def upload():

    user_id = get_jwt_identity()

    file = request.files.get("file")

    try:

        manuscript = upload_manuscript(
            file,
            user_id
        )

        return jsonify({
            "message": "Upload berhasil",
            "manuscript_id": str(manuscript.id),
            "filename": manuscript.original_filename,
            "width": manuscript.width,
            "height": manuscript.height
        }), 201

    except ValueError as error:

        return jsonify({
            "error": str(error)
        }), 400


@manuscript_bp.route("/manuscripts/ai-process", methods=["POST"])
@jwt_required()
def ai_process():
    """Run local YOLO OBB segmentation on one uploaded page."""
    global _ai_service
    file = request.files.get("file")
    if not file:
        return jsonify({"error": "File gambar wajib disertakan."}), 400
    suffix = os.path.splitext(file.filename or "page.png")[1] or ".png"
    temp_path = None
    try:
        if _ai_service is None:
            from app.services.ai_htr_service import ManuscriptAIService
            _ai_service = ManuscriptAIService()
        with tempfile.NamedTemporaryFile(suffix=suffix, delete=False) as temp_file:
            file.save(temp_file)
            temp_path = temp_file.name
        start_time = time.perf_counter()
        rows, annotated = _ai_service.predict(temp_path)
        execution_time_ms = round((time.perf_counter() - start_time) * 1000, 2)
        annotated_io = io.BytesIO()
        annotated.save(annotated_io, format="PNG")
        return jsonify({
            "annotated_image": "data:image/png;base64," + base64.b64encode(annotated_io.getvalue()).decode("ascii"),
            "lines": rows,
            "execution_time_ms": execution_time_ms,
        })
    except FileNotFoundError as error:
        return jsonify({"error": str(error)}), 503
    except Exception as error:
        return jsonify({"error": f"Pemrosesan AI gagal: {error}"}), 500
    finally:
        if temp_path and os.path.exists(temp_path):
            os.remove(temp_path)
