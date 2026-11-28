import { expect, test, type BrowserContext, type Page } from "@playwright/test";

// Siosia 2.17 on the mock backend: one conversation per person (FR-388–391). Two pages: Toria books
// childcare with Ewa, Ewa accepts; two days after the end the appointment's own chat is closed, so
// Ewa's chat button in History opens her conversation with Toria at that topic and the input writes
// into General about it. Toria gets the Messages badge, opens Messages → Ewa → the conversation,
// reads the later reply under the appointment, and the badge goes. Map services are blocked.

async function isolate(context: BrowserContext) {
  await context.route(/router\.project-osrm\.org|nominatim\.openstreetmap\.org|tile\.openstreetmap\.org/, (r) => r.abort());
}

async function onboard(page: Page, nick: string) {
  await page.goto("/?robots=0&siosia=0&launch=0");
  await page.getByLabel("Nickname").fill(nick);
  await page.getByRole("button", { name: "Continue" }).click();
  await expect(page.getByRole("heading", { name: `Hi, ${nick}` })).toBeVisible();
}

async function offer(page: Page, entry: string) {
  await page.getByRole("button", { name: "Profile" }).click();
  await page.getByTestId(`offer-${entry}`).check();
  await expect(page.getByTestId(`offer-${entry}`)).toBeChecked();
  await page.getByRole("dialog").getByRole("button", { name: "Back", exact: true }).click();
}

test("2.17: a message after the end → the Messages badge → Messages → the conversation → read → the badge goes (FR-388, FR-389, FR-391)", async ({ context }) => {
  await isolate(context);
  // One clock for both pages, forwarded once below.
  await context.clock.install({ time: Date.now() });
  const ewa = await context.newPage();
  await onboard(ewa, "Ewa");
  await offer(ewa, "childcare");

  const toria = await context.newPage();
  await onboard(toria, "Toria");
  const start = await toria.evaluate(() => {
    const d = new Date(Math.ceil((Date.now() + 31 * 60_000) / 900_000) * 900_000);
    const p = (n: number) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
  });
  await toria.getByTestId("start-siosia").click();
  await toria.getByTestId("catalog-childcare").click();
  await expect(toria.getByTestId("request-form")).toBeVisible();
  await toria.getByTestId("request-start").fill(start);
  await toria.getByTestId("request-place-here").click();
  await expect(toria.getByTestId("request-place-value")).not.toHaveText("—");
  await toria.getByTestId("request-send").click();
  await expect(toria.getByTestId("planned")).toBeVisible();

  await ewa.getByTestId("start-planned").click();
  const ask = ewa.getByTestId("to-answer");
  await expect(ask).toContainText("To answer (1)", { timeout: 8000 });
  await ask.getByTestId("answer-accept").click();
  await ewa.getByTestId("accept-confirm").click();
  await expect(ewa.getByTestId("appt-status")).toHaveText("Confirmed");
  await ewa.getByRole("dialog").getByRole("button", { name: "Back", exact: true }).first().click();

  // Two days after the end (3 h session): the appointment's own chat closed 24 h after it.
  const ahead = (await toria.evaluate((s) => new Date(s).getTime() + 3 * 3600_000 + 2 * 24 * 3600_000 - Date.now(), start)) as number;
  await context.clock.fastForward(ahead);

  // Ewa: History → the appointment's chat → her conversation with Toria at that topic; the input
  // writes into General about it.
  await ewa.getByTestId("page-back").click();
  await ewa.getByTestId("start-history").click();
  const row = ewa.getByTestId("history-appointment");
  await expect(row).toHaveCount(1, { timeout: 10_000 });
  await row.getByTestId("chat-open").click();
  const conv = ewa.getByTestId("conversation");
  await expect(conv.getByTestId("chat-other")).toContainText("Toria");
  // 2.19 (FR-410): one chat — the day divider and the label where the appointment started
  await expect(conv.getByTestId("conv-start")).toHaveCount(1);
  await expect(conv.getByTestId("conv-start")).toContainText(/^Childcare · /);
  await expect(conv.getByTestId("conv-day").first()).toBeVisible();
  await expect(conv.getByTestId("chat-input")).toHaveAttribute("data-target", /^general\|appt:/);
  await conv.getByTestId("chat-input").fill("Zosia left her scarf");
  await conv.getByTestId("chat-send").click();
  const mine = conv.getByTestId("chat-msg-mine");
  await expect(mine).toContainText("Zosia left her scarf");

  // Toria: the Messages badge on S1 → Messages → Ewa → the conversation: read, the badge goes.
  await toria.getByTestId("page-back").click();
  await expect(toria.getByTestId("messages-badge")).toHaveText("1", { timeout: 10_000 });
  await toria.getByTestId("messages-open").click();
  const person = toria.getByTestId("messages-person");
  await expect(person).toContainText("Ewa");
  await expect(person).toContainText("Zosia left her scarf");
  await person.click();
  const hers = toria.getByTestId("conversation");
  await expect(hers.getByTestId("chat-msg-theirs")).toContainText("Zosia left her scarf");
  await expect(hers.getByTestId("conv-start")).toHaveCount(1); // one chat: the appointment's label, the message after it
  await expect(ewa.getByTestId("chat-read")).toBeVisible({ timeout: 10_000 }); // Ewa sees it read
  await toria.getByRole("dialog").getByRole("button", { name: "Back", exact: true }).click();
  await toria.getByRole("dialog").getByRole("button", { name: "Back", exact: true }).click();
  await expect(toria.getByTestId("messages-badge")).toHaveCount(0, { timeout: 10_000 });
});
