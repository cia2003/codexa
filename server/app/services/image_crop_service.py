import numpy as np
from PIL import Image, ImageDraw


def crop_polygon(image, polygon):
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
