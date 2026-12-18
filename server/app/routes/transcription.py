import io
import json
import math
import os
import time
import uuid

from flask import Blueprint, Response, current_app, jsonify, request, send_file, stream_with_context
from flask_jwt_extended import get_jwt_identity, jwt_required
from PIL import Image, UnidentifiedImageError
from sqlalchemy.exc import SQLAlchemyError

from app.extensions import db
from app.models.manuscript import Manuscript
from app.models.text_line import TextLine
from app.models.transcription import JobStatus, Transcription
from app.models.translation import Translation
from app.services.image_crop_service import crop_polygon
from app.services.storage_service import resolve_manuscript_path
from app.services.upload_service import upload_manuscript


transcription_bp = Blueprint("transcription", __name__)
_model_service = None


def _parse_regions(value):
    try:
        regions = json.loads(value)
    except (TypeError, ValueError):
        return None

    if not isinstance(regions, list) or not regions:
        return None

    parsed = []
    seen_ids = set()
    for region in regions:
        if not isinstance(region, dict):
            return None
        region_id = region.get("id")
        polygon = region.get("polygon")
        if (
            not isinstance(region_id, str)
            or not region_id
            or region_id in seen_ids
            or not isinstance(polygon, list)
            or len(polygon) < 3
        ):
            return None

        points = []
        for point in polygon:
            if not isinstance(point, list) or len(point) != 2:
                return None
            if any(
                isinstance(coordinate, bool)
                or not isinstance(coordinate, (int, float))
                or not math.isfinite(coordinate)
                for coordinate in point
            ):
                return None
            points.append([float(point[0]), float(point[1])])

        parsed.append({"id": region_id, "polygon": points})
        seen_ids.add(region_id)

    return parsed


@transcription_bp.route("/transcription/predict", methods=["POST"])
@jwt_required()
def predict_transcription():
    """Transcribe one uploaded line crop using the local TrOCR model."""
    global _model_service
    uploaded = request.files.get("file")
    if not uploaded:
        return jsonify({"error": "File gambar wajib disertakan."}), 400
    try:
        image = Image.open(io.BytesIO(uploaded.read())).convert("RGB")
    except (UnidentifiedImageError, OSError):
        return jsonify({"error": "File yang diunggah bukan gambar yang valid."}), 400
    try:
        if _model_service is None:
            from app.services.transcription_model_service import TranscriptionModelService
            _model_service = TranscriptionModelService()
        start_time = time.perf_counter()
        text = _model_service.predict(image)
        execution_time_ms = round((time.perf_counter() - start_time) * 1000, 2)
        return jsonify({"text": text, "execution_time_ms": execution_time_ms})
    except FileNotFoundError as error:
        return jsonify({"error": str(error)}), 503
    except Exception:
        return jsonify({"error": "Transkripsi gagal diproses."}), 500


@transcription_bp.route("/transcription/predict-regions", methods=["POST"])
@jwt_required()
def predict_regions():
    """Transcribe editor regions from an uploaded manuscript page."""
    global _model_service
    uploaded = request.files.get("file")
    if not uploaded:
        return jsonify({"error": "File gambar wajib disertakan."}), 400

    regions = _parse_regions(request.form.get("segments"))
    if regions is None:
        return jsonify({"error": "Data poligon baris tidak valid."}), 400

    try:
        image = Image.open(io.BytesIO(uploaded.read())).convert("RGB")
    except (UnidentifiedImageError, OSError):
        return jsonify({"error": "File yang diunggah bukan gambar yang valid."}), 400

    try:
        if _model_service is None:
            from app.services.transcription_model_service import TranscriptionModelService
            _model_service = TranscriptionModelService()
    except FileNotFoundError as error:
        return jsonify({"error": str(error)}), 503
    except Exception as error:
        current_app.logger.exception("Could not initialize transcription model.")
        return jsonify({"error": f"Transkripsi gagal diproses: {error}"}), 500

    def events():
        started = time.perf_counter()
        for region in regions:
            yield f"data: {json.dumps({'type': 'start', 'id': region['id']})}\n\n"
            line_started = time.perf_counter()
            try:
                line = _model_service.predict_regions(image, [region])[0]
                payload = {"type": "line", "id": line["id"], "text": line["text"]}
            except Exception:
                current_app.logger.exception("Transcription failed for region %s.", region["id"])
                payload = {"type": "line", "id": region["id"], "error": "Baris gagal ditranskripsikan."}
            payload["execution_time_ms"] = round((time.perf_counter() - line_started) * 1000, 2)
            yield f"data: {json.dumps(payload, ensure_ascii=False)}\n\n"
        yield f"data: {json.dumps({'type': 'complete', 'execution_time_ms': round((time.perf_counter() - started) * 1000, 2)})}\n\n"

    return Response(
        stream_with_context(events()),
        mimetype="text/event-stream",
        headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
    )


@transcription_bp.route("/transcription/history", methods=["GET"])
@jwt_required()
def transcription_history():
    user_id = uuid.UUID(str(get_jwt_identity()))
    records = (
        db.session.query(Transcription, Manuscript)
        .join(Manuscript, Manuscript.id == Transcription.manuscript_id)
        .filter(Transcription.user_id == user_id)
        .order_by(Transcription.created_at.desc())
        .all()
    )
    return jsonify({
        "items": [
            {
                "id": str(transcription.id),
                "name": transcription.title or manuscript.original_filename,
                "filename": manuscript.original_filename,
                "saved_at": transcription.created_at.isoformat() if transcription.created_at else None,
                "status": transcription.status.value,
                "line_count": TextLine.query.filter_by(
                    transcription_id=transcription.id
                ).count(),
            }
            for transcription, manuscript in records
        ]
    })


@transcription_bp.route("/transcription/history", methods=["POST"])
@jwt_required()
def save_transcription_history():
    user_id = uuid.UUID(str(get_jwt_identity()))
    uploaded = request.files.get("file")
    if not uploaded:
        return jsonify({"error": "File gambar wajib disertakan."}), 400

    regions = _parse_regions(request.form.get("segments"))
    if regions is None:
        return jsonify({"error": "Data poligon baris tidak valid."}), 400

    try:
        submitted_lines = json.loads(request.form.get("lines", "[]"))
    except (TypeError, ValueError):
        return jsonify({"error": "Data transkripsi tidak valid."}), 400
    if not isinstance(submitted_lines, list):
        return jsonify({"error": "Data transkripsi tidak valid."}), 400

    lines_by_id = {}
    for line in submitted_lines:
        if (
            not isinstance(line, dict)
            or not isinstance(line.get("id"), str)
            or line["id"] in lines_by_id
            or not isinstance(line.get("text"), str)
        ):
            return jsonify({"error": "Data transkripsi tidak valid."}), 400
        lines_by_id[line["id"]] = line["text"]
    region_ids = {region["id"] for region in regions}
    if set(lines_by_id) - region_ids:
        return jsonify({"error": "Data transkripsi tidak cocok dengan segmentasi."}), 400

    title = (request.form.get("title") or uploaded.filename or "Manuscript").strip()
    if not title or len(title) > 150:
        return jsonify({"error": "Nama transkripsi harus berisi maksimal 150 karakter."}), 400
    try:
        processing_time_ms = int(float(request.form.get("processing_time_ms", "0")))
        if processing_time_ms < 0:
            raise ValueError
    except (TypeError, ValueError, OverflowError):
        return jsonify({"error": "Durasi pemrosesan tidak valid."}), 400

    manuscript = None
    try:
        manuscript = upload_manuscript(uploaded, user_id, commit=False)
        transcription = Transcription(
            manuscript_id=manuscript.id,
            user_id=user_id,
            title=title,
            status=JobStatus.completed,
            processing_time_ms=processing_time_ms,
        )
        db.session.add(transcription)
        db.session.flush()
        db.session.add_all([
            TextLine(
                transcription_id=transcription.id,
                line_order=index,
                polygon=region["polygon"],
                original_text=lines_by_id.get(region["id"], ""),
            )
            for index, region in enumerate(regions, start=1)
        ])
        db.session.commit()
        return jsonify({
            "id": str(transcription.id),
            "name": title,
            "saved_at": transcription.created_at.isoformat() if transcription.created_at else None,
        }), 201
    except ValueError as error:
        db.session.rollback()
        if manuscript is not None:
            path = resolve_manuscript_path(manuscript.storage_path, user_id)
            if os.path.isfile(path):
                os.remove(path)
        return jsonify({"error": str(error)}), 400
    except SQLAlchemyError:
        db.session.rollback()
        if manuscript is not None:
            path = resolve_manuscript_path(manuscript.storage_path, user_id)
            if os.path.isfile(path):
                os.remove(path)
        current_app.logger.exception("Could not save transcription history.")
        return jsonify({"error": "Transkripsi tidak dapat disimpan ke riwayat."}), 500


@transcription_bp.route("/transcription/history/<uuid:transcription_id>", methods=["GET"])
@jwt_required()
def transcription_history_detail(transcription_id):
    user_id = uuid.UUID(str(get_jwt_identity()))
    record = (
        db.session.query(Transcription, Manuscript)
        .join(Manuscript, Manuscript.id == Transcription.manuscript_id)
        .filter(
            Transcription.id == transcription_id,
            Transcription.user_id == user_id,
        )
        .first()
    )
    if not record:
        return jsonify({"error": "Riwayat transkripsi tidak ditemukan."}), 404

    transcription, manuscript = record
    lines = TextLine.query.filter_by(transcription_id=transcription.id).order_by(TextLine.line_order).all()
    return jsonify({
        "id": str(transcription.id),
        "name": transcription.title or manuscript.original_filename,
        "filename": manuscript.original_filename,
        "saved_at": transcription.created_at.isoformat() if transcription.created_at else None,
        "status": transcription.status.value,
        "processing_time_ms": transcription.processing_time_ms,
        "width": manuscript.width,
        "height": manuscript.height,
        "lines": [
            {
                "line_order": line.line_order,
                "polygon": line.polygon,
                "text": line.corrected_text if line.is_edited and line.corrected_text is not None else line.original_text,
            }
            for line in lines
        ],
    })


@transcription_bp.route("/transcription/history/<uuid:transcription_id>/image", methods=["GET"])
@jwt_required()
def export_transcription_page(transcription_id):
    user_id = uuid.UUID(str(get_jwt_identity()))
    record = (
        db.session.query(Transcription, Manuscript)
        .join(Manuscript, Manuscript.id == Transcription.manuscript_id)
        .filter(
            Transcription.id == transcription_id,
            Transcription.user_id == user_id,
        )
        .first()
    )
    if not record:
        return jsonify({"error": "Riwayat transkripsi tidak ditemukan."}), 404

    _, manuscript = record
    try:
        path = resolve_manuscript_path(manuscript.storage_path, user_id)
    except ValueError:
        return jsonify({"error": "Berkas halaman tidak ditemukan."}), 404
    if not os.path.isfile(path):
        return jsonify({"error": "Berkas halaman tidak ditemukan."}), 404

    return send_file(
        path,
        mimetype=manuscript.mime_type,
        as_attachment=False,
        download_name=manuscript.original_filename,
    )


@transcription_bp.route(
    "/transcription/history/<uuid:transcription_id>/lines/<int:line_order>/image",
    methods=["GET"],
)
@jwt_required()
def transcription_history_line_image(transcription_id, line_order):
    user_id = uuid.UUID(str(get_jwt_identity()))
    record = (
        db.session.query(Transcription, Manuscript)
        .join(Manuscript, Manuscript.id == Transcription.manuscript_id)
        .filter(
            Transcription.id == transcription_id,
            Transcription.user_id == user_id,
        )
        .first()
    )
    if not record:
        return jsonify({"error": "Riwayat transkripsi tidak ditemukan."}), 404

    transcription, manuscript = record
    line = TextLine.query.filter_by(
        transcription_id=transcription.id,
        line_order=line_order,
    ).first()
    if not line or not line.polygon:
        return jsonify({"error": "Crop baris tidak ditemukan."}), 404

    try:
        path = resolve_manuscript_path(manuscript.storage_path, user_id)
        with Image.open(path) as source:
            crop = crop_polygon(source.convert("RGB"), line.polygon)
    except (OSError, ValueError):
        return jsonify({"error": "Gambar baris tidak dapat diproses."}), 404

    image_buffer = io.BytesIO()
    crop.save(image_buffer, format="PNG")
    image_buffer.seek(0)
    return send_file(image_buffer, mimetype="image/png")


@transcription_bp.route("/transcription/history/<uuid:transcription_id>", methods=["PUT"])
@jwt_required()
def update_transcription_history(transcription_id):
    user_id = uuid.UUID(str(get_jwt_identity()))
    transcription = Transcription.query.filter_by(
        id=transcription_id,
        user_id=user_id,
    ).first()
    if not transcription:
        return jsonify({"error": "Riwayat transkripsi tidak ditemukan."}), 404

    payload = request.get_json(silent=True)
    if not isinstance(payload, dict):
        return jsonify({"error": "Data transkripsi tidak valid."}), 400
    title = payload.get("title")
    lines = payload.get("lines")
    if not isinstance(title, str) or not title.strip() or len(title.strip()) > 150:
        return jsonify({"error": "Nama transkripsi tidak valid."}), 400
    if not isinstance(lines, list) or not lines:
        return jsonify({"error": "Data baris transkripsi tidak valid."}), 400

    if any(not isinstance(line, dict) for line in lines):
        return jsonify({"error": "Data transkripsi tidak valid."}), 400
    if any(not isinstance(line.get("text"), str) for line in lines):
        return jsonify({"error": "Data transkripsi tidak valid."}), 400

    regions = _parse_regions(json.dumps([
        {"id": str(index), "polygon": line.get("polygon")}
        for index, line in enumerate(lines, start=1)
    ]))
    if regions is None:
        return jsonify({"error": "Data poligon baris tidak valid."}), 400

    try:
        db.session.query(TextLine).filter_by(transcription_id=transcription.id).delete()
        db.session.add_all([
            TextLine(
                transcription_id=transcription.id,
                line_order=index,
                polygon=region["polygon"],
                original_text=line["text"],
            )
            for index, (region, line) in enumerate(zip(regions, lines), start=1)
        ])
        transcription.title = title.strip()
        db.session.commit()
    except SQLAlchemyError:
        db.session.rollback()
        current_app.logger.exception("Could not update transcription history.")
        return jsonify({"error": "Transkripsi tidak dapat diperbarui."}), 500

    return jsonify({"id": str(transcription.id), "name": transcription.title})


@transcription_bp.route("/transcription/history/<uuid:transcription_id>", methods=["DELETE"])
@jwt_required()
def delete_transcription_history(transcription_id):
    user_id = uuid.UUID(str(get_jwt_identity()))
    record = (
        db.session.query(Transcription, Manuscript)
        .join(Manuscript, Manuscript.id == Transcription.manuscript_id)
        .filter(
            Transcription.id == transcription_id,
            Transcription.user_id == user_id,
        )
        .first()
    )
    if not record:
        return jsonify({"error": "Riwayat transkripsi tidak ditemukan."}), 404

    _, manuscript = record
    try:
        path = resolve_manuscript_path(manuscript.storage_path, user_id)
    except ValueError:
        path = None
    try:
        transcription_ids = [row[0] for row in db.session.query(Transcription.id).filter_by(
            manuscript_id=manuscript.id,
        ).all()]
        deleted_line_count = 0
        if transcription_ids:
            deleted_line_count = db.session.query(TextLine).filter(
                TextLine.transcription_id.in_(transcription_ids),
            ).delete(synchronize_session=False)
            db.session.query(Translation).filter(
                Translation.transcription_id.in_(transcription_ids),
            ).delete(synchronize_session=False)
            db.session.query(Transcription).filter(
                Transcription.id.in_(transcription_ids),
            ).delete(synchronize_session=False)
        db.session.delete(manuscript)
        db.session.commit()
    except SQLAlchemyError:
        db.session.rollback()
        current_app.logger.exception("Could not delete transcription history.")
        return jsonify({"error": "Riwayat transkripsi tidak dapat dihapus."}), 500
    if path and os.path.isfile(path):
        try:
            os.remove(path)
        except OSError:
            current_app.logger.exception("Could not remove manuscript file %s.", path)
    return jsonify({
        "message": "Riwayat transkripsi berhasil dihapus.",
        "deleted_line_count": deleted_line_count,
    })
