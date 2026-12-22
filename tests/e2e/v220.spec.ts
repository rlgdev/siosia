import { expect, test, type BrowserContext, type Page } from "@playwright/test";

// Siosia 2.20 on the mock backend (FR-412, FR-413): home early from someone else's appointment.
// Toria books childcare with Ewa; Roman is in Toria's family. Half an hour into it Roman, from the
// appointment itself, proposes a shorter length; Ewa accepts under To answer; then Roman says he is
// heading home and Ewa sees who is coming — and (2.24, FR-418) the session ends where he will be, on
// every side, with the ride home moved after it. Three pages of one context sharing its clock.

async function isolate(context: BrowserContext) {
  await context.route(/router\.project-osrm\.org|nominatim\.openstreetmap\.org|tile\.openstreetmap\.org/, (r) => r.abort());
}

async function onboard(page: Page, nick: string) {
  await page.goto("/?robots=0&siosia=0&launch=0");
  await page.getByLabel("Nickname").fill(nick);
  await page.getByRole("button", { name: "Continue" }).click();
  await expect(page.getByRole("heading", { name: `Hi, ${nick}` })).toBeVisible();
}

const back = (page: Page) => page.getByRole("dialog").getByRole("button", { name: "Back", exact: true }).first().click();

test("2.20/2.21: the family shortens a session under way (the provider agrees), books her ride home and says it is heading home (FR-412–414)", async ({ context }) => {
  await isolate(context);
  // 2.21: the address search answers with one place (registered after isolate's abort: it wins).
  await context.route(/nominatim\.openstreetmap\.org\/search/, (r) =>
    r.fulfill({ json: [{ lat: "52.2496", lon: "20.9538", display_name: "Wola Park, Warszawa" }], headers: { "access-control-allow-origin": "*" } })
  );
  const t0 = Date.now();
  const ewa = await context.newPage();
  await context.clock.install({ time: t0 });
  await onboard(ewa, "Ewa");
  await ewa.getByRole("button", { name: "Profile" }).click();
  await ewa.getByTestId("offer-childcare").check();
  await back(ewa);

  const roman = await context.newPage();
  await onboard(roman, "Roman");
  const toria = await context.newPage();
  await onboard(toria, "Toria");

  // Toria invites Roman into her family; he joins.
  await toria.getByRole("button", { name: "Profile" }).click();
  await toria.getByTestId("profile-family").click();
  await toria.getByTestId("family-invite").click();
  await toria.getByTestId("family-pick").selectOption({ label: "Roman" });
  await toria.getByTestId("family-send").click();
  await expect(toria.getByTestId("family-invited")).toContainText("Invited: Roman");
  await back(toria);
  await back(toria);
  await roman.getByRole("button", { name: "Profile" }).click();
  await roman.getByTestId("profile-family").click();
  await roman.getByTestId("family-join").click({ timeout: 10_000 });
  await expect(roman.getByTestId("family-members")).toContainText("Toria");
  await back(roman);
  await back(roman);

  // Toria: childcare with Ewa, 3 h from the next quarter hour ≥ 31 min ahead; Ewa accepts.
  const start = await toria.evaluate(() => {
    const d = new Date(Math.ceil((Date.now() + 31 * 60_000) / 900_000) * 900_000);
    const p = (n: number) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
  });
  await toria.getByTestId("start-siosia").click();
  await toria.getByTestId("catalog-childcare").click();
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
  await back(ewa);

  // Half an hour into the session — once: page.clock is the context's clock, shared by the three pages.
  const ahead = (await toria.evaluate((s) => new Date(s).getTime() + 30 * 60_000 - Date.now(), start)) as number;
  await toria.clock.fastForward(ahead);

  // Roman, from the appointment (Toria's — he is family): a new length of 90 min.
  await roman.getByTestId("start-planned").click();
  const his = roman.getByTestId("planned-appointment");
  await expect(his).toContainText("Toria with Ewa", { timeout: 10_000 });
  await his.getByTestId("open-appointment").click();
  await expect(roman.getByTestId("appt-family")).toContainText("as family you can propose a change");
  await expect(roman.getByTestId("appt-when")).toContainText("Now until");
  await roman.getByTestId("appt-change").click();
  await roman.getByTestId("change-mode-length").click();
  await roman.getByTestId("change-minutes").selectOption("90");
  await roman.getByTestId("change-send").click();
  await expect(roman.getByTestId("change-card")).toContainText("Your proposal — waiting for Ewa");

  // Toria sees it as her side's: Roman's, waiting for Ewa — nothing for her to answer.
  await toria.getByTestId("open-appointment").click();
  await expect(toria.getByTestId("change-card")).toContainText("Roman's proposal — waiting for Ewa", { timeout: 8000 });
  await expect(toria.getByTestId("change-accept")).toHaveCount(0);

  // Ewa accepts under To answer; the session now ends 90 min after its start.
  await expect(ask).toContainText("To answer (1)", { timeout: 8000 });
  await ask.getByTestId("planned-change-accept").click();
  await expect(ewa.getByTestId("to-answer")).toHaveCount(0, { timeout: 8000 });
  const end = await roman.evaluate((s) => new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit" }).format(new Date(new Date(s).getTime() + 90 * 60_000)), start);
  await expect(roman.getByTestId("change-card")).toHaveCount(0, { timeout: 8000 });
  await expect(roman.getByTestId("appt-when")).toContainText(`Now until ${end}`);

  // 2.21 (FR-414): Roman books Ewa's ride home at the new end, from the appointment to Wola Park.
  await roman.getByTestId("ride-for-open").click();
  const sheet = roman.getByTestId("ride-for-sheet");
  await expect(sheet).toContainText("A ride home for Ewa");
  await roman.getByTestId("ride-back-dropoff-search").click();
  await roman.getByTestId("ride-back-dropoff-query").fill("Wola Park");
  await roman.getByTestId("ride-back-dropoff-go").click();
  await roman.getByRole("button", { name: /Wola Park/ }).click();
  await expect(roman.getByTestId("ride-back-dropoff-value")).toContainText("Wola Park");
  await expect(roman.getByTestId("ride-for-book")).toBeEnabled({ timeout: 8000 });
  await roman.getByTestId("ride-for-book").click();
  await expect(roman.getByTestId("ride-booked-by")).toHaveText("You booked this ride for Ewa", { timeout: 8000 });
  await expect(roman.getByTestId("ride-for-open")).toHaveCount(0);
  // Ewa: the ride is hers (she may remove it), and she sees who booked it.
  await ewa.getByTestId("planned-appointment").getByTestId("open-appointment").click();
  await expect(ewa.getByTestId("ride-booked-by")).toHaveText("Roman booked this ride for Ewa", { timeout: 8000 });
  await expect(ewa.getByTestId("remove-ride-back")).toBeVisible();
  await back(ewa);

  // Roman is heading home (no location in this browser: the minutes are picked); Ewa sees who.
  await roman.getByTestId("coming-open").click();
  await roman.getByTestId("coming-pick").selectOption("15");
  // 2.24 (V155): 30 min in, 15 min away — the session will end then, and the ride home follows.
  await expect(roman.getByTestId("coming-ends")).toContainText(/Childcare will end at \d\d:\d\d, and the ride home moves to \d\d:\d\d\./);
  await roman.getByTestId("coming-send").click();
  await expect(roman.getByTestId("coming-line")).toContainText(/You told Ewa at \d\d:\d\d: about 15 min\./, { timeout: 8000 });
  await expect(ewa.getByTestId("planned-appointment").getByTestId("coming-line")).toContainText(/Roman is on the way home · about 1[45] min/, { timeout: 8000 });
  await expect(toria.getByTestId("appointment").getByTestId("coming-line")).toContainText(/Roman is on the way home/, { timeout: 8000 });

  // 2.24 (FR-418): the end moved from start + 90 to the arrival (next 5-minute mark), for all of them.
  const ends = await roman.evaluate((s) => {
    const fmt = new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit" });
    return [45, 50].map((m) => fmt.format(new Date(new Date(s).getTime() + m * 60_000)));
  }, start);
  const until = new RegExp(`Now until (${ends.join("|")})`);
  await expect(roman.getByTestId("appt-when")).toContainText(until, { timeout: 8000 });
  await expect(toria.getByTestId("appt-when")).toContainText(until, { timeout: 8000 });
  await ewa.getByTestId("planned-appointment").getByTestId("open-appointment").click();
  await expect(ewa.getByTestId("appt-when")).toContainText(until, { timeout: 8000 });
});
