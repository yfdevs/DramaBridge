import { execFile } from "node:child_process";
import { randomInt } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import type { Locator, Page } from "playwright";

// Chromium screenshots omit the OS cursor. Read Windows' cursors and their click hotspots once.
const readCursors = `
Add-Type -AssemblyName System.Windows.Forms
foreach ($cursor in @([Windows.Forms.Cursors]::Arrow, [Windows.Forms.Cursors]::Hand)) {
  $bitmap = [Drawing.Bitmap]::new($cursor.Size.Width, $cursor.Size.Height)
  $graphics = [Drawing.Graphics]::FromImage($bitmap)
  $cursor.Draw($graphics, [Drawing.Rectangle]::new([Drawing.Point]::Empty, $cursor.Size))
  $stream = [IO.MemoryStream]::new()
  $bitmap.Save($stream, [Drawing.Imaging.ImageFormat]::Png)
  Write-Output "$($cursor.HotSpot.X),$($cursor.HotSpot.Y),$([Convert]::ToBase64String($stream.ToArray()))"
  $stream.Dispose()
  $graphics.Dispose()
  $bitmap.Dispose()
}
`;

export async function installPointer(page: Page) {
  const { stdout } = await promisify(execFile)(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-Command", readCursors],
    { windowsHide: true, timeout: 10000 },
  );
  const icons = stdout
    .trim()
    .split(/\r?\n/)
    .map((line) => {
      const [x, y, data] = line.split(",");
      return { x: Number(x), y: Number(y), src: "data:image/png;base64," + data };
    });
  return page
    .evaluate(async (icons) => {
      const pointer = document.createElement("div");
      pointer.popover = "manual";
      pointer.style.cssText =
        "position:fixed;inset:0 auto auto 0;margin:0;padding:0;border:0;background:transparent;overflow:visible;pointer-events:none;width:0;height:0;filter:drop-shadow(1px 2px 1px #0006)";
      const images = icons.map((icon) => {
        const img = new Image();
        img.src = icon.src;
        img.style.cssText =
          "position:absolute;max-width:none;pointer-events:none;transform-origin:top left";
        pointer.append(img);
        return img;
      });
      await Promise.all(images.map((img) => img.decode()));
      const scale = 28 / images[0].naturalWidth;
      for (const [i, img] of images.entries()) {
        img.style.transform = "scale(" + scale + ")";
        img.style.left = -icons[i].x * scale + "px";
        img.style.top = -icons[i].y * scale + "px";
      }
      document.body.append(pointer);
      pointer.showPopover();
      const start = {
        x: Math.round(innerWidth * (0.3 + Math.random() * 0.24)),
        y: Math.round(innerHeight * (0.25 + Math.random() * 0.35)),
      };
      let { x, y } = start;
      const cursor = {
        draw() {
          const target = document.elementFromPoint(x, y);
          const hand =
            !!target &&
            (getComputedStyle(target).cursor === "pointer" || !!target.closest("button,a"));
          images[0].style.display = hand ? "none" : "block";
          images[1].style.display = hand ? "block" : "none";
          pointer.style.transform = "translate(" + x + "px," + y + "px)";
        },
      };
      document.addEventListener(
        "pointermove",
        (e) => {
          x = e.clientX;
          y = e.clientY;
          cursor.draw();
        },
        true,
      );
      // Modal dialogs also use the top layer. Keep the cursor above each new dialog.
      new MutationObserver(() => {
        if (pointer.matches(":popover-open")) pointer.hidePopover();
        pointer.showPopover();
        cursor.draw();
      }).observe(document.body, { subtree: true, attributes: true, attributeFilter: ["open"] });
      cursor.draw();
      return start;
    }, icons)
    .then((start) => new StudioPointer(page, start));
}

export class StudioPointer {
  constructor(
    private page: Page,
    private position: { x: number; y: number },
  ) {}

  async move(x: number, y: number) {
    const dx = x - this.position.x,
      dy = y - this.position.y;
    const distance = Math.hypot(dx, dy);
    const duration = Math.min(455, randomInt(85, 150) + (distance * randomInt(15, 27)) / 100);
    if (distance > 360 && randomInt(4) === 0) {
      const gap = randomInt(9, 24) / distance;
      await this.glide(x - dx * gap, y - dy * gap, duration * 0.7);
      await sleep(randomInt(22, 46));
      await this.glide(x, y, duration * 0.3);
    } else {
      await this.glide(x, y, duration);
    }
  }

  private async glide(x: number, y: number, duration: number) {
    const dx = x - this.position.x,
      dy = y - this.position.y;
    const distance = Math.hypot(dx, dy);
    const bend = randomInt(-60, 61) * Math.min(1, distance / 400);
    const finishBend = randomInt(-48, 49) * Math.min(1, distance / 400);
    const speed = randomInt(72, 124) / 100;
    const start = performance.now();
    while (true) {
      const t = Math.min(1, (performance.now() - start) / duration) ** speed;
      const ease = t * t * (3 - 2 * t);
      const arc =
        (4 * ease * (1 - ease) * (bend * (1 - ease) + finishBend * ease)) / Math.max(distance, 1);
      await this.page.mouse.move(
        this.position.x + dx * ease - dy * arc,
        this.position.y + dy * ease + dx * arc,
      );
      if (t === 1) break;
      await sleep(4);
    }
    this.position = { x, y };
  }

  async click(target: Locator, timeout = 15000) {
    await target.scrollIntoViewIfNeeded({ timeout });
    const box = await target.boundingBox({ timeout });
    if (!box) throw new Error("工作台按钮不可见");
    // Playwright click offsets are relative to the padding box in viewport pixels.
    const position = {
      x: (box.width * randomInt(31, 70)) / 100,
      y: (box.height * randomInt(34, 67)) / 100,
    };
    await this.move(box.x + position.x, box.y + position.y);
    await sleep(randomInt(70, 185));
    await target.click({ position, delay: randomInt(52, 110), timeout });
  }
}
