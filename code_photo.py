"""Turn a photo (or video) into coloured code characters.

The window opens full of code, then the code slowly turns into the picture from the bottom up.

Run:  python code_photo.py my_photo.jpg
4K:   python code_photo.py my_photo.jpg --save-video
Keys: R = replay, S = save as PNG, Esc = quit. You can also drop a new file on the window.
"""
import argparse
import shutil
import subprocess
import sys
import time
from pathlib import Path

import cv2
import numpy as np
import pygame

CHARS = " .,:;-=+*<>/(){}[]?$&#%@"
FONTS = "menlo,consolas,dejavusansmono,couriernew"
VIDEO_TYPES = {".mp4", ".mov", ".avi", ".mkv", ".webm", ".m4v"}
BACKGROUND = (8, 10, 16)
CODE_COLOR = (200, 200, 200)
BRIGHTNESS = 1.3  # brightness of the photo: 1 = normal, bigger = brighter
WAIT_TIME = 0.07  # part of the animation that shows only code, before the picture starts
FLY_TIME = 0.15  # part of the picture building that each character spends flying


class Glyphs:
    """Every character drawn once, sorted from the emptiest to the fullest."""

    def __init__(self, font_size):
        font = pygame.font.Font(pygame.font.match_font(FONTS), font_size)
        self.w, self.h = font.size("M")

        def draw_char(char):
            picture = font.render(char, True, (255, 255, 255), (0, 0, 0))
            mask = pygame.surfarray.array3d(picture)[:, :, 0].T / 255.0
            return mask[: self.h, : self.w]

        # Characters used for the picture
        drawn = sorted((draw_char(char) for char in CHARS), key=lambda mask: mask.sum())

        # How much of its cell each character fills, scaled to 0..1
        ink = np.array([mask.sum() for mask in drawn])
        self.ink = ink / ink.max()

        # Characters used for the code text. We show this file's own code.
        text = " ".join(Path(__file__).read_text(encoding="utf-8").split())
        letters = sorted(set(text))
        self.code = np.array([len(drawn) + letters.index(char) for char in text])
        drawn += [draw_char(char) for char in letters]

        # For each character keep only the pixels that are not empty
        self.pixels = []
        for mask in drawn:
            ys, xs = np.nonzero(mask > 0.1)
            self.pixels.append((ys, xs, mask[ys, xs].astype(np.float32)))


class Art:
    """The grid of characters for one photo or one video."""

    def __init__(self, path, glyphs, max_size):
        self.glyphs = glyphs
        self.video = None
        if Path(path).suffix.lower() in VIDEO_TYPES:
            self.video = cv2.VideoCapture(str(path))
            ok, image = self.video.read()
            self.fps = self.video.get(cv2.CAP_PROP_FPS) or 30
        else:
            image = cv2.imread(str(path))
            ok = image is not None
        if not ok:
            raise ValueError(f"Could not open '{path}'. Use a JPG, PNG, WEBP or MP4 file.")

        # Fit the picture on the screen without stretching it
        self.photo_shape = image.shape
        height, width = image.shape[:2]
        scale = min(max_size[0] / width, max_size[1] / height)
        self.cols = max(1, int(width * scale / glyphs.w))
        self.rows = max(1, int(height * scale / glyphs.h))
        self.size = (self.cols * glyphs.w, self.rows * glyphs.h)

        # Final place of every character
        ys, xs = np.mgrid[0 : self.rows, 0 : self.cols]
        self.home = np.stack([xs.ravel() * glyphs.w, ys.ravel() * glyphs.h], axis=1).astype(np.float32)
        self.scatter()
        self.set_image(image)

    def scatter(self):
        """Pick the code text, and how and when every character will move."""
        count = len(self.home)
        self.code = np.resize(self.glyphs.code, count)
        self.jump = np.random.normal(0, 12 * self.glyphs.w, (count, 2)).astype(np.float32)

        # The picture starts at the bottom row, with a little randomness to look natural
        from_bottom = 1 - self.home[:, 1] / self.size[1]
        order = 0.9 * from_bottom + np.random.uniform(0, 0.1, count)
        self.delay = order * (1 - FLY_TIME)

    def set_image(self, image):
        """Choose a character and a colour for every cell."""
        small = cv2.resize(image, (self.cols, self.rows), interpolation=cv2.INTER_AREA)
        gray = cv2.cvtColor(small, cv2.COLOR_BGR2GRAY)
        # Boost local contrast so eyes, hair and edges stay clear
        gray = cv2.createCLAHE(clipLimit=2.0, tileGridSize=(4, 4)).apply(gray)
        light = (gray.ravel() / 255.0) ** (1 / BRIGHTNESS)
        self.photo_chars = np.abs(light[:, None] - self.glyphs.ink[None, :]).argmin(axis=1)

        # Thin characters look dark, so make their colours brighter
        color = small[:, :, ::-1].reshape(-1, 3).astype(np.float32)
        peak = np.maximum(color.max(axis=1, keepdims=True), 1)
        self.photo_colors = color / peak * np.minimum(90 * BRIGHTNESS + 165 * light[:, None], 255)

    def next_frame(self):
        """Move a video forward by one frame, and loop at the end."""
        ok, image = self.video.read()
        if not ok:
            self.video.set(cv2.CAP_PROP_POS_FRAMES, 0)
            ok, image = self.video.read()
        if ok:
            self.set_image(image)

    def draw(self, progress=1.0):
        """Return the picture as an RGB array. progress: 0 = only code, 1 = finished photo."""
        width, height = self.size
        canvas = np.empty((height, width, 3), np.uint8)
        canvas[:] = BACKGROUND
        flat = canvas.reshape(-1, 3)

        # t: 0 = still code, 1 = already part of the picture
        building = (progress - WAIT_TIME) / (1 - WAIT_TIME)
        t = np.clip((building - self.delay) / FLY_TIME, 0, 1)
        if progress >= 1:
            t[:] = 1

        # Each character flies out and comes back, changing from code to photo on the way
        place = (self.home + self.jump * np.sin(np.pi * t)[:, None]).round().astype(np.int32)
        chars = np.where(t < 0.5, self.code, self.photo_chars)
        colors = CODE_COLOR + (self.photo_colors - CODE_COLOR) * t[:, None]

        for number, (ys, xs, strength) in enumerate(self.glyphs.pixels):
            who = np.flatnonzero(chars == number)
            if len(who) == 0 or len(ys) == 0:
                continue
            px = place[who, 0, None] + xs
            py = place[who, 1, None] + ys
            rgb = colors[who, None, :] * strength[None, :, None]
            inside = (px >= 0) & (px < width) & (py >= 0) & (py < height)
            flat[py[inside] * width + px[inside]] = np.maximum(rgb[inside], BACKGROUND)
        return canvas


def show(path, font_size, seconds):
    pygame.init()
    screen_w, screen_h = pygame.display.get_desktop_sizes()[0]
    max_size = (screen_w * 0.95, screen_h * 0.85)
    glyphs = Glyphs(font_size)
    art = Art(path, glyphs, max_size)
    window = pygame.display.set_mode(art.size)
    pygame.display.set_caption("Code Photo")
    clock = pygame.time.Clock()
    began = time.time()
    finished = False

    while True:
        for event in pygame.event.get():
            if event.type == pygame.QUIT:
                return
            if event.type == pygame.DROPFILE:
                try:
                    art = Art(event.file, glyphs, max_size)
                except ValueError as error:
                    print(error)
                    continue
                window = pygame.display.set_mode(art.size)
                began, finished = time.time(), False
            if event.type == pygame.KEYDOWN:
                if event.key == pygame.K_ESCAPE:
                    return
                if event.key == pygame.K_r:
                    art.scatter()
                    began, finished = time.time(), False
                if event.key == pygame.K_s:
                    name = time.strftime("code_photo_%Y%m%d_%H%M%S.png")
                    cv2.imwrite(name, art.draw()[:, :, ::-1])
                    print("Saved", Path(name).resolve())

        progress = (time.time() - began) / seconds
        if art.video:
            art.next_frame()
        # A finished photo does not change, so there is no need to draw it again
        if not finished:
            picture = art.draw(progress)
            pygame.surfarray.blit_array(window, picture.swapaxes(0, 1))
            finished = progress >= 1 and not art.video
        pygame.display.flip()
        clock.tick(art.fps if art.video else 60)


def save_video(path, font_size, seconds):
    """Save the whole animation as a 4K MP4 file."""
    if not shutil.which("ffmpeg"):
        raise ValueError("ffmpeg is needed to save a video. Install it with: brew install ffmpeg")
    pygame.font.init()

    # Bigger letters, so the 4K video has the same look as the window
    glyphs = Glyphs(round(font_size * 2.7))
    art = Art(path, glyphs, (3840, 2160))
    frame_w, frame_h = 3840, 2160
    if art.photo_shape[0] > art.photo_shape[1]:  # tall photo: make a tall video
        frame_w, frame_h = 2160, 3840
        art = Art(path, glyphs, (frame_w, frame_h))
    left = (frame_w - art.size[0]) // 2
    top = (frame_h - art.size[1]) // 2
    frame = np.empty((frame_h, frame_w, 3), np.uint8)
    frame[:] = BACKGROUND

    fps = art.fps if art.video else 30
    moving = round(seconds * fps)
    total = moving + round(3 * fps)  # show the finished picture for 3 more seconds
    name = Path(time.strftime("code_photo_4k_%Y%m%d_%H%M%S.mp4")).resolve()
    command = ["ffmpeg", "-v", "error", "-f", "rawvideo", "-pix_fmt", "rgb24",
               "-s", f"{frame_w}x{frame_h}", "-r", str(fps), "-i", "-",
               "-vf", "scale=out_color_matrix=bt709:out_range=tv",
               "-c:v", "libx264", "-preset", "fast", "-crf", "17", "-pix_fmt", "yuv420p",
               "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709",
               "-movflags", "+faststart", str(name)]
    encoder = subprocess.Popen(command, stdin=subprocess.PIPE)
    for number in range(total):
        # A finished photo does not change, so the last frame is used again
        if number <= moving or art.video:
            picture = art.draw(number / moving)
            frame[top : top + art.size[1], left : left + art.size[0]] = picture
        encoder.stdin.write(frame.tobytes())
        if art.video:
            art.next_frame()
        print(f"\rSaving 4K video: {100 * (number + 1) // total}%", end="", flush=True)
    encoder.stdin.close()
    if encoder.wait() != 0:
        raise ValueError("ffmpeg could not save the video.")
    print("\nSaved", name)


def main():
    parser = argparse.ArgumentParser(description="Turn a photo or video into code characters.")
    parser.add_argument("file", help="photo or video to convert")
    parser.add_argument("--size", type=int, default=10, help="letter size; smaller = more detail (default 10)")
    parser.add_argument("--seconds", type=float, default=30, help="length of the animation (default 30)")
    parser.add_argument("--save-video", action="store_true", help="save a 4K MP4 instead of opening a window")
    args = parser.parse_args()
    if args.size < 4 or args.seconds <= 0:
        parser.error("--size must be 4 or more, and --seconds must be above 0")
    try:
        if args.save_video:
            save_video(args.file, args.size, args.seconds)
        else:
            show(args.file, args.size, args.seconds)
    except ValueError as error:
        sys.exit(str(error))
    finally:
        pygame.quit()


if __name__ == "__main__":
    main()
