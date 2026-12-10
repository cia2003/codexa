import os
import uuid

from PIL import Image
from werkzeug.utils import secure_filename

from flask import current_app

from app.extensions import db
from app.models.manuscript import Manuscript


ALLOWED_EXTENSIONS = {
    "png", "jpg", "jpeg", "tif", "tiff"
}


def upload_manuscript(file, user_id, *, commit=True):

    if not file:
        raise ValueError("File tidak ditemukan")

    original_filename = secure_filename(
        file.filename
    )

    extension = original_filename.rsplit(
        ".", 1
    )[-1].lower()

    if extension not in ALLOWED_EXTENSIONS:
        raise ValueError("Format file tidak didukung")

    # Membaca gambar untuk memvalidasi format dan dimensi
    image = Image.open(file.stream)
    image.verify()

    file.stream.seek(0)

    image = Image.open(file.stream)

    width, height = image.size
    mime_type = Image.MIME.get(
        image.format,
        "application/octet-stream"
    )
    file.stream.seek(0)

    file_id = str(uuid.uuid4())

    filename = f"{file_id}.{extension}"

    upload_root = os.path.abspath(current_app.config["UPLOAD_FOLDER"])
    user_folder = os.path.join(upload_root, str(user_id))

    os.makedirs(user_folder, exist_ok=True)

    full_path = os.path.join(
        user_folder,
        filename
    )

    staging_path = f"{full_path}.{uuid.uuid4().hex}.tmp"
    try:
        file.save(staging_path)
        os.replace(staging_path, full_path)
    finally:
        if os.path.exists(staging_path):
            os.remove(staging_path)

    manuscript = Manuscript(
        user_id=user_id,
        original_filename=original_filename,
        storage_path=os.path.relpath(full_path, upload_root).replace(os.sep, "/"),
        mime_type=mime_type,
        file_size=os.path.getsize(full_path),
        width=width,
        height=height
    )

    try:
        db.session.add(manuscript)
        db.session.flush()
        if commit:
            db.session.commit()
    except Exception:
        db.session.rollback()
        if os.path.isfile(full_path):
            os.remove(full_path)
        raise

    return manuscript
