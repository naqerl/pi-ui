import { type Browser, describe, test } from "@e2e-dev/web";
import { expect } from "e2e";

const at = (second: number) => new Date(Date.UTC(2026, 0, 1, 12, 0, second)).toISOString();

const longBody = [
  "# Ship plan",
  "",
  "Use **small** steps.",
  "",
  ...Array.from({ length: 30 }, (_, index) => `- Step ${index + 1} keeps the body long.`),
].join("\n");

const longRationale = [
  "The card hides too much detail when a task has a long rationale.",
  "The modal keeps the full text readable without widening the card.",
  ...Array.from(
    { length: 10 },
    (_, index) => `Paragraph ${index + 1} keeps the rationale long enough to overflow.`,
  ),
].join("\n\n");

const snapshot = {
  conversationId: "task-detail-e2e",
  messages: [],
  activity: [],
  run: "idle",
  queue: [],
  usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: 0 },
  context: { tokens: 0, window: null, percent: null },
  tasks: {
    revision: 1_000_000,
    tasks: [
      {
        id: "t1",
        title: "Ship the modal",
        status: "open",
        parentId: null,
        blockedBy: ["t2"],
        createdAt: at(0),
        proposedAt: null,
        body: longBody,
        rationale: longRationale,
        completedAt: null,
        completion: null,
      },
      {
        id: "t2",
        title: "Review the details",
        status: "done",
        parentId: null,
        blockedBy: [],
        createdAt: at(1),
        proposedAt: null,
        completedAt: at(20),
        completion: {
          timeSpentMinutes: 25,
          timeSpentText: "25m",
          tokens: 1200,
          evidence: "commit 9c58abc",
        },
      },
      {
        id: "p1",
        title: "Clean the cache",
        status: "proposed",
        parentId: null,
        blockedBy: [],
        createdAt: at(2),
        proposedAt: at(2),
        rationale: "The cache keeps stale entries for a whole day and needs a cleanup path.",
        completedAt: null,
        completion: null,
      },
      {
        id: "p2",
        title: "Draft the cache cleanup",
        status: "planning",
        parentId: null,
        blockedBy: [],
        createdAt: at(3),
        proposedAt: null,
        body: [
          "# Clean the cache",
          "",
          "The cache keeps stale entries for a whole day.",
          "",
          "- Drop entries older than a day.",
          "- Keep the last successful run.",
        ].join("\n"),
        completedAt: null,
        completion: null,
      },
    ],
  },
};

/** Swaps the mocked state and refreshes the serial group's existing app. */
async function openSnapshot(
  app: { open(path?: string): Promise<void> },
  browser: Browser,
  payload: typeof snapshot,
  width: number,
  height: number,
) {
  await browser.setViewport({ width, height });
  await browser.unrouteAll();
  await browser.route("**/api/state**", async (route) => {
    await route.fulfill({ json: JSON.parse(JSON.stringify(payload)) });
  });
  await app.open("/?page=tasks");
}

/**
 * Elements on the tasks page whose content is wider than their own box. Only
 * the nodes that intentionally clip their own overflow are exempt: the
 * offscreen dashboard pager is excluded by scanning inside the tasks page,
 * visually-hidden labels and the ellipsised run-error label never show it, and
 * a carousel viewport/track marks itself with data-overflow-clip.
 */
async function horizontalOverflow(browser: Browser) {
  return browser.evaluate(() => {
    const page = document.querySelector<HTMLElement>('[data-testid="tasks-page"]');
    if (page === null) return [null];
    const nodes = [document.documentElement, document.body, page, ...page.querySelectorAll("*")];
    return nodes
      .filter((node) => {
        const style = getComputedStyle(node);
        const clipped =
          node.closest(".sr-only") !== null ||
          node.closest('[data-testid="run-error-open"]') !== null ||
          node.hasAttribute("data-overflow-clip");
        return style.display !== "none" && style.visibility !== "hidden" && !clipped;
      })
      .filter((node) => node.scrollWidth > node.clientWidth)
      .slice(0, 8)
      .map((node) => ({
        tag: node.tagName.toLowerCase(),
        testId: node.getAttribute("data-testid"),
        className: node.className.toString().slice(0, 120),
        scrollWidth: node.scrollWidth,
        clientWidth: node.clientWidth,
      }));
  });
}

async function paneSteps(browser: Browser) {
  return browser.evaluate(() => {
    const side = document.querySelector<HTMLElement>('[data-col="side"]');
    const mid = document.querySelector<HTMLElement>('[data-testid="tasks-mid-col"]');
    const chat = document.querySelector<HTMLElement>('[data-testid="tasks-chat-col"]');
    const bar = document.querySelector<HTMLElement>('[data-testid="task-details-bar"]');
    const detail = document.querySelector<HTMLElement>('[data-testid="task-detail"]');
    const openTrigger = document.querySelector<HTMLElement>(
      '[data-testid="task-section-active"] > button',
    );
    const firstCard = document.querySelector<HTMLElement>(
      '[data-testid="task-section-active"] [data-task-card]',
    );
    if (
      side === null ||
      mid === null ||
      chat === null ||
      bar === null ||
      detail === null ||
      openTrigger === null ||
      firstCard === null
    ) {
      return null;
    }
    const sideBox = side.getBoundingClientRect();
    const midBox = mid.getBoundingClientRect();
    const chatBox = chat.getBoundingClientRect();
    const barBox = bar.getBoundingClientRect();
    const detailBox = detail.getBoundingClientRect();
    const openBox = openTrigger.getBoundingClientRect();
    const cardBox = firstCard.getBoundingClientRect();
    return {
      sideToDetail: Math.round(midBox.left - sideBox.right),
      detailToChat: Math.round(chatBox.left - midBox.right),
      barToDetail: Math.round(detailBox.top - barBox.bottom),
      openToCard: Math.round(cardBox.top - openBox.bottom),
      sideWidth: Math.round(sideBox.width),
      detailTop: Math.round(detailBox.top),
      chatTop: Math.round(chatBox.top),
    };
  });
}

async function expectProjectAboveBody(browser: Browser) {
  const projectAboveBody = await browser.evaluate(() => {
    const detail = document.querySelector<HTMLElement>('[data-testid="task-detail"]');
    // Desktop moves project into the kebab; only mobile keeps it in the header.
    if (detail?.getAttribute("data-layout") === "desktop") return true;
    const project = document.querySelector<HTMLElement>('[data-testid="task-project-line"]');
    const body = document.querySelector<HTMLElement>('[data-testid="task-body-section"]');
    if (project === null || body === null) return null;
    return !!(project.compareDocumentPosition(body) & Node.DOCUMENT_POSITION_FOLLOWING);
  });
  expect(projectAboveBody).toBe(true);
}
describe("task detail against a mocked state route", { serial: true }, () => {
  test("on a phone the browser back closes the task detail and keeps the tasks route", async ({
    app,
    browser,
    screen,
  }) => {
    await openSnapshot(app, browser, snapshot, 390, 844);
    await expect(screen.getByTestId("tasks-page")).toHaveAttribute("data-layout", "stack");

    await screen.getByRole("button", { name: "Open Ship the modal" }).tap();
    await expect(screen.getByTestId("task-detail")).toBeVisible();
    await browser.back();

    await expect(screen.getByTestId("task-detail")).toHaveCount(0);
    await expect(screen.getByTestId("task-list")).toBeVisible();
    expect(
      await browser.evaluate(() => ({
        pathname: window.location.pathname,
        page: new URLSearchParams(window.location.search).get("page"),
      })),
    ).toEqual({ pathname: "/", page: "tasks" });
  });

  test("on a desktop a selected task stays beside the list and Escape closes it", async ({
    app,
    browser,
    screen,
  }) => {
    await openSnapshot(app, browser, snapshot, 1280, 800);
    await expect(screen.getByTestId("tasks-page")).toHaveAttribute("data-layout", "split");
    await expect(screen.getByTestId("task-detail-empty")).toBeVisible();
    await screen.getByRole("button", { name: "Open proposal Clean the cache" }).tap();
    await expect(screen.getByTestId("task-detail-empty")).toHaveCount(0);
    await expect(screen.getByTestId("task-detail")).toHaveAttribute(
      "aria-label",
      "Clean the cache",
    );
    await expect(screen.getByTestId("task-detail-close")).toHaveCount(0);
    await expect(screen.getByTestId("task-t1").getByTestId("task-id-t1")).toHaveText("t1");
    await expect(screen.getByTestId("proposal-p1").getByTestId("task-id-p1")).toHaveText("p1");

    await screen.getByRole("button", { name: "Open Ship the modal" }).tap();
    await expect(screen.getByTestId("task-detail")).toHaveAttribute("aria-label", "Ship the modal");
    await expect(screen.getByTestId("task-detail")).toBeVisible();
    await expectProjectAboveBody(browser);
    await expect(screen.getByTestId("task-filters")).toHaveCount(0);

    // One assertion holds both stacks to the same rhythm, so they cannot drift apart.
    const rhythm = await browser.evaluate(() => {
      const detail = document.querySelector<HTMLElement>('[data-testid="task-detail-stack"]');
      const list = document.querySelector<HTMLElement>('[data-testid="task-list"]');
      if (detail === null || list === null) return null;
      return {
        detail: getComputedStyle(detail).rowGap,
        list: getComputedStyle(list).rowGap,
      };
    });
    expect(rhythm).toEqual({ detail: "8px", list: "8px" });

    const contentTop = await browser.evaluate(() => {
      const pane = document.querySelector<HTMLElement>('[data-testid="task-detail"]');
      const bar = document.querySelector<HTMLElement>('[data-testid="task-details-bar"]');
      const description = document.querySelector<HTMLElement>('[data-testid="task-body-section"]');
      const openTrigger = document.querySelector<HTMLElement>(
        '[data-testid="task-section-active"] > button',
      );
      const firstCard = document.querySelector<HTMLElement>(
        '[data-testid="task-section-active"] [data-task-card]',
      );
      if (
        pane === null ||
        bar === null ||
        description === null ||
        openTrigger === null ||
        firstCard === null
      ) {
        return null;
      }
      const paneBox = pane.getBoundingClientRect();
      const barBox = bar.getBoundingClientRect();
      return {
        barAbovePane: barBox.bottom <= paneBox.top,
        barGap: Math.round(paneBox.top - barBox.bottom),
        listStep: Math.round(
          firstCard.getBoundingClientRect().top - openTrigger.getBoundingClientRect().bottom,
        ),
        label: (bar.textContent ?? "").includes("Task details"),
        hasTitle: document.querySelector('[data-testid="task-title"]') !== null,
        hasMeta: document.querySelector('[data-testid="task-header-meta"]') !== null,
        hasBlockers: document.querySelector('[data-testid="task-blockers-card"]') !== null,
        barBeforeBody: !!(
          bar.compareDocumentPosition(description) & Node.DOCUMENT_POSITION_FOLLOWING
        ),
      };
    });
    expect(contentTop).not.toBeNull();
    expect(contentTop?.barAbovePane).toBe(true);
    // The section step under the bar and under the list's "Open" header is one 8px value.
    expect({ barGap: contentTop?.barGap, listStep: contentTop?.listStep }).toEqual({
      barGap: 8,
      listStep: 8,
    });
    expect(contentTop?.label).toBe(true);
    expect(contentTop?.hasTitle).toBe(false);
    expect(contentTop?.hasMeta).toBe(false);
    expect(contentTop?.barBeforeBody).toBe(true);
    expect(contentTop?.hasBlockers).toBe(false);

    const sides = await browser.evaluate(() => {
      const list = document.querySelector<HTMLElement>('[data-testid="task-list"]');
      const detail = document.querySelector<HTMLElement>('[data-testid="task-detail"]');
      if (list === null || detail === null) return null;
      return detail.getBoundingClientRect().left > list.getBoundingClientRect().right;
    });
    expect(sides).toBe(true);

    const body = await browser.evaluate(() => {
      const node = document.querySelector<HTMLElement>('[data-testid="task-body"]');
      const detail = document.querySelector<HTMLElement>('[data-testid="task-detail"]');
      const composer = document.querySelector<HTMLElement>('[data-testid="composer-dock"]');
      const rationale = document.querySelector<HTMLElement>('[data-testid="task-rationale"]');
      const planCard = document.querySelector<HTMLElement>('[data-testid="task-plan-card"]');
      const scrollers = Array.from(document.querySelectorAll<HTMLElement>("[data-plan-scroll]"));
      const plan = scrollers[0] ?? null;
      if (
        node === null ||
        detail === null ||
        composer === null ||
        rationale === null ||
        planCard === null ||
        plan === null
      ) {
        return null;
      }
      const style = getComputedStyle(node);
      const detailBox = detail.getBoundingClientRect();
      const betweenOverflow: string[] = [];
      let current = node.parentElement;
      while (current !== null && current !== planCard) {
        betweenOverflow.push(getComputedStyle(current).overflowY);
        current = current.parentElement;
      }
      plan.scrollTop = plan.scrollHeight;
      return {
        overflowY: style.overflowY,
        maxHeight: style.maxHeight,
        flexGrow: style.flexGrow,
        height: node.clientHeight,
        scrolls: node.scrollHeight > node.clientHeight,
        planCount: scrollers.length,
        planIsCard: plan === planCard,
        planScrolled: plan.scrollTop > 0,
        bodyScrolled: node.scrollTop,
        documentScrolled: document.scrollingElement?.scrollTop ?? 0,
        betweenOverflow,
        cardOverflow: detail.scrollHeight - detail.clientHeight,
        rationaleInside: rationale.getBoundingClientRect().bottom <= detailBox.bottom + 1,
        aboveComposer: detailBox.bottom <= composer.getBoundingClientRect().top,
      };
    });
    expect(body?.overflowY).toBe("visible");
    expect(body?.maxHeight).toBe("none");
    expect(body?.flexGrow).toBe("0");
    expect(body?.height).toBeGreaterThan(0);
    expect(body?.scrolls).toBe(false);
    expect(body?.planCount).toBe(1);
    expect(body?.planIsCard).toBe(true);
    expect(body?.planScrolled).toBe(true);
    expect(body?.bodyScrolled).toBe(0);
    expect(body?.documentScrolled).toBe(0);
    expect(body?.betweenOverflow.every((value) => value === "visible")).toBe(true);
    expect(body?.cardOverflow).toBeLessThanOrEqual(1);
    expect(body?.rationaleInside).toBe(true);
    expect(body?.aboveComposer).toBe(true);

    // Keep the header-to-pane 8px step as visual evidence at the review width.
    await app.screenshot("tasks-detail-header-1280-after");

    // Escape closes the desktop detail so the nav dock can return to full width.
    await browser.keyboard.press("Escape");
    await expect(screen.getByTestId("task-detail")).toHaveCount(0);
    await expect(screen.getByTestId("task-detail-empty")).toBeVisible();
  });

  test("the actions menu removes proposed and done tasks", async ({ app, browser, screen }) => {
    await openSnapshot(app, browser, snapshot, 1280, 800);

    await screen.getByRole("button", { name: "Open proposal Clean the cache" }).tap();
    await expect(screen.getByTestId("task-detail")).toHaveAttribute(
      "aria-label",
      "Clean the cache",
    );
    await screen.getByTestId("task-detail-menu").tap();
    const remove = screen.getByTestId("task-detail-remove");
    await expect(remove).toBeEnabled();
    await expect(remove).toHaveAttribute("aria-label", "Remove Clean the cache task");
    await browser.keyboard.press("Escape");
    await expect(screen.getByTestId("task-detail-menu-content")).toHaveCount(0);

    const doneDay = screen.getByTestId("task-day-2026-01-01");
    await expect(doneDay).toHaveCount(1);
    if ((await doneDay.getAttribute("data-open")) !== "true") {
      await doneDay.getByRole("button").tap();
    }
    await expect(doneDay).toHaveAttribute("data-open", "true");

    await screen.getByRole("button", { name: "Open Review the details" }).tap();
    await expect(screen.getByTestId("task-detail")).toHaveAttribute(
      "aria-label",
      "Review the details",
    );
    await screen.getByTestId("task-detail-menu").tap();
    await expect(remove).toBeEnabled();
    await expect(remove).toHaveAttribute("aria-label", "Remove Review the details task");
  });

  test("on a wide screen the detail header spans the detail and plan columns", async ({
    app,
    browser,
    screen,
  }) => {
    await openSnapshot(app, browser, snapshot, 1440, 900);
    await screen.getByRole("button", { name: "Open Ship the modal" }).tap();
    await expect(screen.getByTestId("task-header")).toBeVisible();

    const wide = await browser.evaluate(() => {
      const header = document.querySelector<HTMLElement>('[data-testid="task-header"]');
      const detail = document.querySelector<HTMLElement>('[data-testid="tasks-mid-col"]');
      const plan = document.querySelector<HTMLElement>('[data-testid="tasks-chat-col"]');
      if (header === null || detail === null || plan === null) return null;
      const h = header.getBoundingClientRect();
      const d = detail.getBoundingClientRect();
      const p = plan.getBoundingClientRect();
      return {
        leftGap: Math.abs(h.left - d.left),
        rightGap: Math.abs(h.right - p.right),
        aboveDetail: h.top < d.top,
        abovePlan: h.top < p.top,
        detailWidth: d.width,
        planWidth: p.width,
      };
    });
    expect(wide).not.toBeNull();
    expect(wide?.leftGap ?? Number.POSITIVE_INFINITY).toBeLessThanOrEqual(2);
    expect(wide?.rightGap ?? Number.POSITIVE_INFINITY).toBeLessThanOrEqual(2);
    expect(wide?.aboveDetail).toBe(true);
    expect(wide?.abovePlan).toBe(true);
    expect(wide?.detailWidth ?? 0).toBeGreaterThanOrEqual(280);
    expect(wide?.planWidth ?? 0).toBeGreaterThanOrEqual(300);
    expect(wide?.planWidth ?? 0).toBeLessThanOrEqual(400);
    expect(await horizontalOverflow(browser)).toEqual([]);

    // 16px only at the list↔details boundary; the body↔chat pane gap is 8px.
    const steps = await paneSteps(browser);
    expect(steps).not.toBeNull();
    expect(steps?.sideToDetail).toBe(16);
    expect(steps?.detailToChat).toBe(8);
    expect(steps?.barToDetail).toBe(8);
    expect(steps?.openToCard).toBe(8);
    expect(steps?.sideWidth).toBe(320);
    expect(steps?.detailTop).toBe(steps?.chatTop);

    // The reporter judges the layout by eye, so keep the wide frame as evidence.
    await app.screenshot("tasks-wide");

    await browser.setViewport({ width: 1280, height: 800 });
    await expect(screen.getByTestId("tasks-page")).toHaveAttribute("data-layout", "split");
    expect(await horizontalOverflow(browser)).toEqual([]);
    const steps1280 = await paneSteps(browser);
    expect(steps1280?.sideToDetail).toBe(16);
    expect(steps1280?.detailToChat).toBe(8);
    expect(steps1280?.sideWidth).toBe(320);
    expect(steps1280?.detailTop).toBe(steps1280?.chatTop);

    await browser.setViewport({ width: 1024, height: 800 });
    await expect(screen.getByTestId("tasks-page")).toHaveAttribute("data-layout", "split");
    expect(await horizontalOverflow(browser)).toEqual([]);
    const steps1024 = await paneSteps(browser);
    expect(steps1024?.sideToDetail).toBe(16);
    expect(steps1024?.detailToChat).toBe(8);

    await openSnapshot(app, browser, snapshot, 390, 844);
    await screen.getByRole("button", { name: "Open Ship the modal" }).tap();
    await expect(screen.getByTestId("task-detail")).toHaveAttribute("data-layout", "mobile");

    const phone = await browser.evaluate(() => {
      const header = document.querySelector<HTMLElement>('[data-testid="task-header"]');
      const detail = document.querySelector<HTMLElement>('[data-testid="task-detail"]');
      // The plan pane starts at its first card, directly below the detail header.
      const plan = document.querySelector<HTMLElement>('[data-testid="task-detail-stack"]');
      if (header === null || detail === null || plan === null) return null;
      const h = header.getBoundingClientRect();
      const d = detail.getBoundingClientRect();
      const p = plan.getBoundingClientRect();
      return {
        insideDetail: detail.contains(header),
        within:
          h.left >= d.left - 1 &&
          h.right <= d.right + 1 &&
          h.top >= d.top - 1 &&
          h.bottom <= d.bottom + 1,
        headerPlanGap: p.top - h.bottom,
        headerBeforePlan: !!(
          header.compareDocumentPosition(plan) & Node.DOCUMENT_POSITION_FOLLOWING
        ),
        detailBeforePlan: !!(
          detail.compareDocumentPosition(plan) & Node.DOCUMENT_POSITION_FOLLOWING
        ),
      };
    });
    expect(phone).not.toBeNull();
    expect(phone?.insideDetail).toBe(true);
    expect(phone?.within).toBe(true);
    expect(phone?.headerPlanGap).toBe(0);
    expect(phone?.headerBeforePlan).toBe(true);
    expect(phone?.detailBeforePlan).toBe(true);
    expect(await horizontalOverflow(browser)).toEqual([]);
  });

  test("full screen hands the width to the open task and gives it back", async ({
    app,
    browser,
    screen,
  }) => {
    await openSnapshot(app, browser, snapshot, 1280, 800);
    const sent: string[] = [];
    // The mocked ledger has no server task, so the dock's POST is answered here: the
    // assertion is that the hidden chat column still sends for the open task.
    await browser.route("**/api/tasks/t1/chat", async (route) => {
      if (route.request.method !== "POST") {
        await route.continue();
        return;
      }
      const body = JSON.parse(route.request.postData ?? "{}") as { text?: string };
      const text = body.text ?? "";
      sent.push(text);
      const message = { id: "sent-1", role: "user", text, timestamp: at(30), order: 1 };
      await route.fulfill({
        json: { message, mode: "queue", queued: false, placed: true, queue: [] },
      });
    });
    await screen.getByRole("button", { name: "Open Ship the modal" }).tap();
    await expect(screen.getByTestId("task-detail")).toHaveAttribute("aria-label", "Ship the modal");

    const readLayout = () =>
      browser.evaluate(() => {
        const grid = document.querySelector<HTMLElement>('[data-tasks-split="open"]');
        const page = document.querySelector<HTMLElement>('[data-testid="tasks-page"]');
        const side = document.querySelector<HTMLElement>('[data-col="side"]');
        const chat = document.querySelector<HTMLElement>('[data-testid="tasks-chat-col"]');
        const detail = document.querySelector<HTMLElement>('[data-testid="tasks-mid-col"]');
        const header = document.querySelector<HTMLElement>('[data-testid="task-header"]');
        if (
          grid === null ||
          page === null ||
          side === null ||
          chat === null ||
          detail === null ||
          header === null
        ) {
          return null;
        }
        const detailBox = detail.getBoundingClientRect();
        const headerBox = header.getBoundingClientRect();
        return {
          fullscreen: grid.getAttribute("data-fullscreen"),
          columns: getComputedStyle(grid).gridTemplateColumns.split(" ").length,
          sideDisplay: getComputedStyle(side).display,
          chatDisplay: getComputedStyle(chat).display,
          chatMounted: chat.querySelector('[data-testid="task-agent-transcript"]') !== null,
          chatInert: chat.hasAttribute("inert"),
          detailWidth: Math.round(detailBox.width),
          headerWidth: Math.round(headerBox.width),
          contentWidth: Math.round(page.getBoundingClientRect().width) - 32,
          headerStartsAtDetail: Math.round(headerBox.left - detailBox.left),
        };
      });

    const input = screen.getByTestId("task-agent-input");
    await input.fill("/full");
    await expect(screen.getByTestId("composer-command-fullscreen")).toBeVisible();
    await input.press("Enter");

    await expect(input).toHaveValue("");
    await expect(screen.getByTestId("task-detail-fullscreen-exit")).toBeVisible();
    await expect(screen.getByTestId("task-detail-back")).toHaveCount(0);
    const full = await readLayout();
    expect(full).toMatchObject({
      fullscreen: "true",
      columns: 1,
      sideDisplay: "none",
      chatDisplay: "none",
      chatInert: true,
      headerStartsAtDetail: 0,
    });
    expect(full?.chatMounted).toBe(true);
    expect(full?.detailWidth).toBe(full?.contentWidth);
    expect(full?.headerWidth).toBe(full?.contentWidth);
    expect(await horizontalOverflow(browser)).toEqual([]);
    // Enter ran the command; it did not send the text to the task agent.
    expect(sent).toEqual([]);

    // Escape leaves full screen and keeps the detail open; nothing was sent.
    await input.press("Escape");
    await expect(screen.getByTestId("task-detail-back")).toBeVisible();
    await expect(screen.getByTestId("task-detail")).toHaveAttribute("aria-label", "Ship the modal");
    const restored = await readLayout();
    expect(restored).toMatchObject({ fullscreen: null, columns: 3, sideDisplay: "flex" });
    expect(restored?.chatDisplay).not.toBe("none");

    // The dock still has focus, so the next Escape closes the detail from there.
    await input.press("Escape");
    await expect(screen.getByTestId("task-detail")).toHaveCount(0);
    expect(sent).toEqual([]);
    await screen.getByRole("button", { name: "Open Ship the modal" }).tap();
    await expect(screen.getByTestId("task-detail")).toBeVisible();

    // The corner cross is the other way out, and the dock keeps its task session.
    await input.fill("/full");
    await expect(screen.getByTestId("composer-command-fullscreen")).toBeVisible();
    await input.press("Enter");
    await expect(screen.getByTestId("task-detail-fullscreen-exit")).toBeVisible();
    await screen.getByTestId("task-detail-fullscreen-exit").tap();
    await expect(screen.getByTestId("task-detail-back")).toBeVisible();
    await expect(screen.getByTestId("task-detail-fullscreen-exit")).toHaveCount(0);
    await expect(screen.getByTestId("task-detail")).toHaveAttribute("aria-label", "Ship the modal");

    await input.fill("Plan the cache");
    await input.press("Enter");
    await expect(screen.getByTestId("task-agent-chat")).toContainText("Plan the cache");
    expect(sent).toEqual(["Plan the cache"]);
  });

  test("on a phone the Plan tab keeps the dock bar over the scrolling body", async ({
    app,
    browser,
    screen,
  }) => {
    await openSnapshot(app, browser, snapshot, 390, 844);
    // The one-row dock is geometry, not a motion test, but the mid-flight sample
    // below needs the existing 220 ms collapse instead of reduced motion.
    await browser.emulateMedia({ reducedMotion: "no-preference" });
    await screen.getByRole("button", { name: "Open Ship the modal" }).tap();
    await expect(screen.getByTestId("task-detail")).toHaveAttribute("data-layout", "mobile");

    const readPlan = () =>
      browser.evaluate(() => {
        const shell = document.querySelector<HTMLElement>('[data-testid="composer-dock-shell"]');
        const dock = document.querySelector<HTMLElement>('[data-testid="composer-dock"]');
        const input = document.querySelector<HTMLElement>('[data-testid="task-agent-input"]');
        const body = document.querySelector<HTMLElement>('[data-testid="composer-body"]');
        const line = document.querySelector<HTMLElement>(".ink-line");
        const detail = document.querySelector<HTMLElement>('[data-testid="task-detail"]');
        const header = document.querySelector<HTMLElement>('[data-testid="task-header"]');
        const plan = document.querySelector<HTMLElement>(
          '[data-testid="task-detail"] section[aria-label="Plan"]',
        );
        const stack = document.querySelector<HTMLElement>('[data-testid="task-detail-stack"]');
        if (
          shell === null ||
          dock === null ||
          input === null ||
          body === null ||
          line === null ||
          detail === null ||
          header === null ||
          plan === null ||
          stack === null
        ) {
          return null;
        }
        const shellBox = shell.getBoundingClientRect();
        const dockBox = dock.getBoundingClientRect();
        const detailBox = detail.getBoundingClientRect();
        const headerBox = header.getBoundingClientRect();
        const planBox = plan.getBoundingClientRect();
        const stackBox = stack.getBoundingClientRect();
        const lastBodyRow = plan.querySelectorAll("li")[plan.querySelectorAll("li").length - 1];
        return {
          overlay: shell.getAttribute("data-overlay"),
          shellHeight: shellBox.height,
          dockHeight: dockBox.height,
          dockTop: dockBox.top,
          dockBottom: dockBox.bottom,
          dockInert: dock.closest("[inert]") !== null,
          inputVisible:
            getComputedStyle(input).visibility !== "hidden" && input.getClientRects().length > 0,
          inputInert: input.closest("[inert]") !== null,
          bodyCollapsed: body.getAttribute("data-collapsed"),
          bodyHeight: body.getBoundingClientRect().height,
          lineHeight: line.getBoundingClientRect().height,
          planBottom: planBox.bottom,
          planHeight: planBox.height,
          planTop: planBox.top,
          planPaddingBottom: Number.parseFloat(getComputedStyle(plan).paddingBottom),
          planScrollTop: plan.scrollTop,
          lastBodyBottom: lastBodyRow?.getBoundingClientRect().bottom ?? null,
          headerBottom: headerBox.bottom,
          planFlush:
            Math.abs(planBox.left - detailBox.left) <= 1 &&
            Math.abs(planBox.right - detailBox.right) <= 1,
          stackFlush: Math.abs(stackBox.left - detailBox.left) <= 1,
          viewportHeight: window.innerHeight,
        };
      });

    await expect
      .poll(
        async () => {
          const read = await readPlan();
          if (read === null) return null;
          const settled =
            read.overlay === "true" &&
            Math.abs(read.shellHeight - read.dockHeight) <= 1 &&
            !read.inputVisible;
          return settled ? read.overlay : `${read.overlay}:${read.shellHeight}`;
        },
        { timeout: 1_500 },
      )
      .toBe("true");

    const planOpen = await readPlan();
    expect(planOpen).not.toBeNull();
    expect(planOpen?.overlay).toBe("true");
    expect(planOpen?.shellHeight ?? 0).toBeGreaterThan(0);
    expect(
      Math.abs((planOpen?.shellHeight ?? 0) - (planOpen?.dockHeight ?? 0)),
    ).toBeLessThanOrEqual(1);
    expect(planOpen?.bodyCollapsed).toBe("true");
    expect(planOpen?.bodyHeight ?? Number.POSITIVE_INFINITY).toBeLessThanOrEqual(1);
    expect(planOpen?.lineHeight ?? 0).toBeGreaterThan(0);
    expect(Math.abs((planOpen?.dockHeight ?? 0) - (planOpen?.lineHeight ?? 0))).toBeLessThanOrEqual(
      1,
    );
    // The create-surface dock is 90 px; the Plan tab must be one line tall, not
    // that full box with an empty row under the bar.
    expect(planOpen?.dockHeight ?? Number.POSITIVE_INFINITY).toBeLessThan(90);
    expect(planOpen?.inputVisible).toBe(false);
    expect(planOpen?.inputInert).toBe(true);
    expect(planOpen?.planTop ?? Number.POSITIVE_INFINITY).toBeLessThanOrEqual(
      (planOpen?.headerBottom ?? 0) + 1,
    );
    expect(planOpen?.planFlush).toBe(true);
    expect(planOpen?.stackFlush).toBe(true);
    expect(
      Math.abs((planOpen?.planBottom ?? 0) - (planOpen?.viewportHeight ?? 0)),
    ).toBeLessThanOrEqual(1);
    expect(
      Math.abs((planOpen?.dockBottom ?? 0) - (planOpen?.viewportHeight ?? 0)),
    ).toBeLessThanOrEqual(1);
    expect(planOpen?.dockTop ?? Number.POSITIVE_INFINITY).toBeLessThan(
      planOpen?.planBottom ?? Number.NEGATIVE_INFINITY,
    );
    expect(
      Math.abs((planOpen?.planPaddingBottom ?? 0) - (planOpen?.dockHeight ?? 0)),
    ).toBeLessThanOrEqual(1);
    await expect(screen.getByTestId("working-status")).toBeVisible();
    await expect(screen.getByTestId("page-dots")).toBeVisible();
    await expect(screen.getByTestId("plan-task-toggle")).toHaveCount(0);
    await app.screenshot("task-plan-dock-overlay");

    await browser.evaluate(async () => {
      const plan = document.querySelector<HTMLElement>(
        '[data-testid="task-detail"] section[aria-label="Plan"]',
      );
      if (plan === null) return null;
      plan.scrollTop = plan.scrollHeight;
      await new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      );
      return null;
    });
    const planScrolled = await readPlan();
    expect(planScrolled?.planScrollTop ?? 0).toBeGreaterThan(0);
    expect(
      Math.abs((planScrolled?.planBottom ?? 0) - (planScrolled?.viewportHeight ?? 0)),
    ).toBeLessThanOrEqual(1);
    expect(planScrolled?.lastBodyBottom ?? Number.POSITIVE_INFINITY).toBeLessThanOrEqual(
      (planScrolled?.dockTop ?? 0) + 1,
    );
    expect(await horizontalOverflow(browser)).toEqual([]);

    // Record every frame across the tap so the expansion cannot be missed by a
    // round trip: the body must grow through the existing 220 ms curve.
    await browser.evaluate(() => {
      const body = document.querySelector<HTMLElement>('[data-testid="composer-body"]');
      const dock = document.querySelector<HTMLElement>('[data-testid="composer-dock"]');
      if (body === null || dock === null) return null;
      const samples: Array<{ bodyHeight: number; dockHeight: number }> = [];
      let running = true;
      const sample = () => {
        if (!running) return;
        samples.push({
          bodyHeight: body.getBoundingClientRect().height,
          dockHeight: dock.getBoundingClientRect().height,
        });
        requestAnimationFrame(sample);
      };
      requestAnimationFrame(sample);
      (
        window as Window & {
          __dockFlight?: {
            samples: Array<{ bodyHeight: number; dockHeight: number }>;
            stop: () => void;
          };
        }
      ).__dockFlight = { samples, stop: () => (running = false) };
      return null;
    });
    await screen.getByTestId("task-tab-chat").tap();
    await expect
      .poll(
        async () => {
          const read = await readPlan();
          if (read === null) return null;
          const settled =
            read.overlay === null &&
            Math.abs(read.shellHeight - read.dockHeight) <= 1 &&
            read.inputVisible;
          return settled ? read.overlay : `${read.overlay}:${read.shellHeight}`;
        },
        { timeout: 1_500 },
      )
      .toBe(null);
    const chatOpen = await readPlan();
    const flight = await browser.evaluate(() => {
      const recorder = (
        window as Window & {
          __dockFlight?: {
            samples: Array<{ bodyHeight: number; dockHeight: number }>;
            stop: () => void;
          };
        }
      ).__dockFlight;
      recorder?.stop();
      return recorder?.samples ?? [];
    });
    const fullBodyHeight = chatOpen?.bodyHeight ?? 0;
    expect(fullBodyHeight).toBeGreaterThan(0);
    const firstMoved = flight.find((sample) => sample.bodyHeight > 1);
    expect(firstMoved?.bodyHeight ?? Number.POSITIVE_INFINITY).toBeLessThan(fullBodyHeight);
    expect(firstMoved?.dockHeight ?? Number.POSITIVE_INFINITY).toBeLessThan(
      chatOpen?.dockHeight ?? 0,
    );
    expect(chatOpen?.overlay).toBe(null);
    expect(chatOpen?.bodyCollapsed).toBe("false");
    expect(chatOpen?.shellHeight ?? 0).toBeGreaterThan(0);
    expect(chatOpen?.inputVisible).toBe(true);
    expect(chatOpen?.bodyHeight ?? 0).toBeGreaterThan(0);
    expect(
      Math.abs(
        (chatOpen?.dockHeight ?? 0) - ((chatOpen?.lineHeight ?? 0) + (chatOpen?.bodyHeight ?? 0)),
      ),
    ).toBeLessThanOrEqual(1);
    expect(Math.abs((chatOpen?.planBottom ?? 0) - (chatOpen?.dockTop ?? 0))).toBeLessThanOrEqual(1);
    await expect(screen.getByTestId("page-dots")).toBeVisible();
    await app.screenshot("task-chat-dock-visible");

    await screen.getByTestId("task-tab-plan").tap();
    await expect
      .poll(
        async () => {
          const read = await readPlan();
          if (read === null) return null;
          const settled =
            read.overlay === "true" &&
            Math.abs(read.shellHeight - read.dockHeight) <= 1 &&
            Math.abs(read.planBottom - read.viewportHeight) <= 1;
          return settled ? read.overlay : `${read.overlay}:${read.shellHeight}`;
        },
        { timeout: 1_500 },
      )
      .toBe("true");
    const planAgain = await readPlan();
    expect(planAgain?.bodyCollapsed).toBe("true");
    expect(planAgain?.planHeight ?? 0).toBeGreaterThan(0);
    expect(
      Math.abs((planAgain?.planBottom ?? 0) - (planAgain?.viewportHeight ?? 0)),
    ).toBeLessThanOrEqual(1);
    expect(
      Math.abs((planAgain?.dockHeight ?? 0) - (planAgain?.lineHeight ?? 0)),
    ).toBeLessThanOrEqual(1);
    expect(
      Math.abs((planAgain?.planPaddingBottom ?? 0) - (planAgain?.dockHeight ?? 0)),
    ).toBeLessThanOrEqual(1);
    expect(await horizontalOverflow(browser)).toEqual([]);
  });

  test("a draft's decision controls end its plan body without a card of their own", async ({
    app,
    browser,
    screen,
  }) => {
    const title = "Draft the cache cleanup";
    const readDecision = () =>
      browser.evaluate(() => {
        const controls = document.querySelector<HTMLElement>(
          '[data-testid="task-decision-actions"]',
        );
        const body = document.querySelector<HTMLElement>('[data-testid="task-body"]');
        const plan = document.querySelector<HTMLElement>('[data-testid="task-plan-card"]');
        const detail = document.querySelector<HTMLElement>('[data-testid="task-detail"]');
        if (controls === null || body === null || plan === null || detail === null) return null;
        const lastBlock = body.firstElementChild?.firstElementChild?.lastElementChild ?? null;
        const style = getComputedStyle(controls);
        let surface: HTMLElement | null = controls.parentElement;
        while (surface !== null && surface !== detail) {
          const background = getComputedStyle(surface).backgroundColor;
          if (background !== "rgba(0, 0, 0, 0)" && background !== "transparent") break;
          surface = surface.parentElement;
        }
        return {
          groups: document.querySelectorAll('[data-testid="task-decision-actions"]').length,
          insideBody: body.contains(controls),
          insidePlan: plan.contains(controls),
          belowLastBlock:
            lastBlock === null
              ? null
              : controls.getBoundingClientRect().top >=
                lastBlock.getBoundingClientRect().bottom - 0.5,
          lastBlock: lastBlock?.tagName ?? null,
          borderWidths: [
            style.borderTopWidth,
            style.borderRightWidth,
            style.borderBottomWidth,
            style.borderLeftWidth,
          ],
          background: style.backgroundColor,
          boxShadow: style.boxShadow,
          surface: surface?.getAttribute("data-testid") ?? null,
        };
      });

    await openSnapshot(app, browser, snapshot, 390, 844);
    await screen
      .getByTestId("draft-p2")
      .getByRole("button", { name: `Open draft ${title}` })
      .tap();
    await expect(screen.getByTestId("task-decision-actions")).toBeVisible();
    const phone = await readDecision();
    expect(phone).not.toBeNull();
    expect(phone?.groups).toBe(1);
    expect(phone?.insideBody).toBe(true);
    expect(phone?.insidePlan).toBe(true);
    expect(phone?.belowLastBlock).toBe(true);
    expect(phone?.lastBlock).toBe("UL");
    expect(phone?.borderWidths).toEqual(["0px", "0px", "0px", "0px"]);
    expect(phone?.background).toBe("rgba(0, 0, 0, 0)");
    expect(phone?.boxShadow).toBe("none");
    expect(phone?.surface).toBe("task-plan-card");
    await app.screenshot("task-draft-decision");

    await openSnapshot(app, browser, snapshot, 1280, 800);
    await screen
      .getByTestId("draft-p2")
      .getByRole("button", { name: `Open draft ${title}` })
      .tap();
    await expect(screen.getByTestId("task-decision-actions")).toBeVisible();
    const wide = await readDecision();
    expect(wide).not.toBeNull();
    expect(wide?.groups).toBe(1);
    expect(wide?.insideBody).toBe(true);
    expect(wide?.insidePlan).toBe(true);
    expect(wide?.belowLastBlock).toBe(true);
    expect(wide?.borderWidths).toEqual(["0px", "0px", "0px", "0px"]);
    expect(wide?.background).toBe("rgba(0, 0, 0, 0)");
    expect(wide?.boxShadow).toBe("none");
    expect(wide?.surface).toBe("task-plan-card");
    expect(await horizontalOverflow(browser)).toEqual([]);
  });

  test("body markdown links and copy controls stay interactive until the text is clicked", async ({
    app,
    browser,
    screen,
  }) => {
    const code = "const answer = 42;";
    const payload = JSON.parse(JSON.stringify(snapshot));
    payload.tasks.tasks[0].body = `See [docs](https://example.com).\n\n\`\`\`ts\n${code}\n\`\`\``;
    await openSnapshot(app, browser, payload, 1280, 800);
    await screen.getByRole("button", { name: "Open Ship the modal" }).tap();

    const body = screen.getByTestId("task-body");
    const link = body.getByRole("link", { name: "docs" });
    await browser.evaluate(() => {
      const anchor = document.querySelector<HTMLAnchorElement>('[data-testid="task-body"] a');
      const target = window as unknown as { linkClicked?: boolean };
      anchor?.addEventListener("click", (event) => {
        event.preventDefault();
        target.linkClicked = true;
      });
      return true;
    });
    await link.focus();
    await expect(screen.getByTestId("task-body-input")).toHaveCount(0);
    await link.press("Enter");
    await expect
      .poll(() =>
        browser.evaluate(
          () => (window as unknown as { linkClicked?: boolean }).linkClicked ?? false,
        ),
      )
      .toBe(true);
    await expect(screen.getByTestId("task-body-input")).toHaveCount(0);
    await browser.evaluate(() => {
      (window as unknown as { linkClicked?: boolean }).linkClicked = false;
      return true;
    });
    await link.click();
    await expect
      .poll(() =>
        browser.evaluate(
          () => (window as unknown as { linkClicked?: boolean }).linkClicked ?? false,
        ),
      )
      .toBe(true);
    await expect(screen.getByTestId("task-body-input")).toHaveCount(0);

    await browser.evaluate(() => {
      const target = window as unknown as { copied?: string };
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: {
          writeText: async (text: string) => {
            target.copied = text;
          },
        },
      });
      return true;
    });
    const copy = body.getByRole("button");
    await copy.focus();
    await browser.keyboard.press("Space");
    await expect(copy).toHaveAttribute("aria-label", "Copied");
    expect(
      await browser.evaluate(() => (window as unknown as { copied?: string }).copied ?? null),
    ).toBe(code);
    await expect(screen.getByTestId("task-body-input")).toHaveCount(0);
  });
});
