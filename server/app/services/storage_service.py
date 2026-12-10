import os
from pathlib import Path

from flask import current_app


def upload_roots():
    server_dir = Path(current_app.root_path).parent.resolve()
    configured_root = Path(current_app.config["UPLOAD_FOLDER"]).expanduser().resolve()
    return tuple(dict.fromkeys((
        configured_root,
        (server_dir / "storage" / "uploads").resolve(),
        (server_dir.parent / "storage" / "uploads").resolve(),
    )))


def _is_within(root, path):
    try:
        return os.path.commonpath((str(root), str(path))) == str(root)
    except ValueError:
        return False


def resolve_manuscript_path(storage_path, user_id=None):
    stored = Path(str(storage_path).replace("\\", "/"))
    roots = upload_roots()
    candidates = []

    if stored.is_absolute():
        candidates.append(stored.resolve())
    else:
        parts = stored.parts
        if len(parts) >= 3 and parts[:2] == ("storage", "uploads"):
            relative_path = Path(*parts[2:])
            candidates.extend(root / relative_path for root in roots)
        else:
            candidates.append(roots[0] / stored)
            candidates.extend(root / stored for root in roots[1:])

    allowed_roots = roots
    if user_id is not None:
        allowed_roots = tuple(root / str(user_id) for root in roots)

    safe_candidates = []
    for candidate in candidates:
        resolved = candidate.resolve()
        if any(_is_within(allowed, resolved) for allowed in allowed_roots):
            safe_candidates.append(resolved)

    if not safe_candidates:
        raise ValueError("Lokasi berkas manuskrip tidak valid.")

    for candidate in safe_candidates:
        if candidate.is_file():
            return str(candidate)
    return str(safe_candidates[0])
