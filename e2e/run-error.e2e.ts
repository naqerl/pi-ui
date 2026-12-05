import { describe, test } from "@e2e-dev/web";
import { expect } from "e2e";

test("a failed run shows a thin dismissible error header without another action", async ({
  app,
  browser,
  screen,
}) => {
  await browser.setViewport({ width: 390, height: 844 });
  await app.open("/");
  const composer = screen.getByRole("textbox", "Message");
  await browser.evaluate(async () => {
    await fetch("/api/e2e/push", { method: "DELETE" });
    await fetch("/api/push/subscribe", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        endpoint: "https://push.example/e2e-run-error",
        keys: { p256dh: "run-error-key", auth: "run-error-auth" },
      }),
    });
    return true;
  });
  await composer.fill("DELEGATE_FAIL");
  await screen.getByRole("button", "Send").tap();

  const header = screen.getByTestId("run-error-header");
  await expect(header).toBeVisible({ timeout: 30_000 });
  // One failure, one header: the surface must not grow a second copy.
  await expect.poll(async () => screen.getByTestId("run-error-header").count()).toBe(1);
  await expect(screen.getByTestId("composer-error")).toHaveCount(0);
  await expect(screen.getByTestId("run-error-class")).toHaveText(/Error$/);

  // The failure reaches the phone over the existing push path, with a chat deep link.
  await expect
    .poll(async () =>
      browser.evaluate(async () => {
        const response = await fetch("/api/e2e/push", { cache: "no-store" });
        const body = (await response.json()) as {
          notifications?: Array<{ title?: unknown; body?: unknown; url?: unknown }>;
        };
        const match = body.notifications?.find((item) => item.title === "Turn failed in chat");
        return match === undefined
          ? null
          : {
              body: typeof match.body === "string" ? match.body : null,
              url: typeof match.url === "string" ? match.url : null,
            };
      }),
    )
    .toEqual({ body: expect.stringMatching(/delegate failure/i), url: "/chat" });
  const placement = await browser.evaluate(() => {
    const element = document.querySelector<HTMLElement>('[data-testid="run-error-header"]');
    if (element === null) return null;
    return {
      position: getComputedStyle(element).position,
      height: element.getBoundingClientRect().height,
      color: getComputedStyle(element.querySelector<HTMLElement>("div") ?? element).color,
    };
  });
  expect(placement?.position).toBe("absolute");
  expect(placement?.height ?? 99).toBeLessThan(40);
  // The danger token supplies the colour; the literal red is not in the header.
  expect(placement?.color).not.toBe("rgb(255, 0, 0)");

  // The same single host survives the wide layout.
  await browser.setViewport({ width: 1280, height: 900 });
  await expect.poll(async () => screen.getByTestId("run-error-header").count()).toBe(1);

  await screen.getByTestId("run-error-open").tap();
  await expect(screen.getByTestId("run-error-dialog")).toBeVisible();
  await expect(screen.getByTestId("run-error-dialog")).toContainText(/DELEGATE_FAIL|failure/i);
  await browser.keyboard.press("Escape");
  await expect(screen.getByTestId("run-error-dialog")).toHaveCount(0);

  // It stays until acknowledged, then the server clears it and no refresh brings it back.
  await screen.getByTestId("run-error-dismiss").tap();
  await expect(header).toHaveCount(0);
  await expect.poll(async () => screen.getByTestId("run-error-header").count()).toBe(0);

  // A page switch is a new render, not a resurrection.
  await screen.getByTestId("page-dot-tasks").tap();
  await expect.poll(async () => screen.getByTestId("run-error-header").count()).toBe(0);
  await screen.getByTestId("page-dot-chat").tap();
  await expect.poll(async () => screen.getByTestId("run-error-header").count()).toBe(0);
});

describe("connection health against one shared app", { serial: true }, () => {
  async function armStreamFailure(
    browser: {
      evaluate: <T, A = undefined>(fn: (arg: A) => T | Promise<T>, arg?: A) => Promise<T>;
    },
    count: number,
  ): Promise<number> {
    return browser.evaluate(async (next: number) => {
      const response = await fetch("/api/e2e/stream/fail", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ count: next }),
      });
      return response.status;
    }, count);
  }

  test("a redeploy reopens the stream and the strip heals without a tap", async ({
    app,
    browser,
    screen,
  }) => {
    await browser.setViewport({ width: 390, height: 844 });
    await app.open("/");
    await expect(screen.getByRole("button", { name: "Send" })).toBeVisible({ timeout: 15_000 });

    expect(await armStreamFailure(browser, 3)).toBe(200);
    const header = screen.getByTestId("run-error-header");
    await expect.poll(() => header.count(), { timeout: 12_000 }).toBe(1);
    await expect(screen.getByTestId("run-error-class")).toHaveText("ConnectionError");

    const text = `message during the gap ${Date.now()}`;
    await screen.getByRole("textbox", "Message").fill(text);
    await screen.getByRole("button", { name: "Send" }).tap();

    await expect(header).toHaveCount(0, { timeout: 25_000 });
    await expect(browser.locator('[data-role="user"]').filter({ hasText: text })).toHaveCount(1);
    await expect(screen.getByText(`Echo: ${text}`, { exact: false })).toBeVisible({
      timeout: 20_000,
    });
    await expect(browser.locator('[data-role="user"]').filter({ hasText: text })).toHaveCount(1);
  });

  test("a blip shorter than the grace never flashes the strip", async ({
    app,
    browser,
    screen,
  }) => {
    await app.open("/");
    await expect(screen.getByRole("button", { name: "Send" })).toBeVisible({ timeout: 15_000 });
    expect(await armStreamFailure(browser, 0)).toBe(200);

    const appeared = await browser.evaluate(async () => {
      let seen = false;
      const observer = new MutationObserver(() => {
        if (document.querySelector('[data-testid="run-error-header"]') !== null) seen = true;
      });
      observer.observe(document.body, { childList: true, subtree: true });
      for (let attempt = 0; attempt < 8; attempt += 1) {
        window.dispatchEvent(new Event("online"));
        await new Promise((resolve) => setTimeout(resolve, 150));
      }
      await new Promise((resolve) => setTimeout(resolve, 2_500));
      observer.disconnect();
      return seen || document.querySelector('[data-testid="run-error-header"]') !== null;
    });
    expect(appeared).toBe(false);
  });

  test("a dismissed outage stays hidden and the next one shows again", async ({
    app,
    browser,
    screen,
  }) => {
    await app.open("/");
    await expect(screen.getByRole("button", { name: "Send" })).toBeVisible({ timeout: 15_000 });
    expect(await armStreamFailure(browser, 3)).toBe(200);

    const header = screen.getByTestId("run-error-header");
    await expect.poll(() => header.count(), { timeout: 12_000 }).toBe(1);
    await screen.getByTestId("run-error-dismiss").tap();
    await expect(header).toHaveCount(0);

    await new Promise((resolve) => setTimeout(resolve, 2_500));
    await expect(header).toHaveCount(0);

    expect(await armStreamFailure(browser, 0)).toBe(200);
    await browser.evaluate(() => {
      window.dispatchEvent(new Event("online"));
      return true;
    });
    await expect.poll(() => header.count(), { timeout: 10_000 }).toBe(0);

    expect(await armStreamFailure(browser, 2)).toBe(200);
    await expect.poll(() => header.count(), { timeout: 12_000 }).toBe(1);
  });
});
