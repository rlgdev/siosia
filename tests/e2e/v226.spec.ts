import { expect, test, type BrowserContext, type Page } from "@playwright/test";

// Siosia 2.26 on the mock backend (FR-424, FR-426, FR-427): the driver on the way says "running late"
// and the rider sees it; two asks for another pickup time are shown one after the other; and the
// headers of S1's screens fit phones 320 and 360 px wide, in English and Polish.

async function isolate(context: BrowserContext) {
  await context.route(/router\.project-osrm\.org|nominatim\.openstreetmap\.org|tile\.openstreetmap\.org/, (r) => r.abort());
}

async function onboard(page: Page, nick: string) {
  await page.goto("/?launch=0&robots=0&siosia=0");
  await page.getByLabel("Nickname").fill(nick);
  await page.getByRole("button", { name: "Continue" }).click();
  await expect(page.getByRole("heading", { name: `Hi, ${nick}` })).toBeVisible();
}

async function goOnline(driver: Page) {
  await onboard(driver, "Adam");
  await driver.getByTestId("start-siosia").click();
  await driver.getByTestId("catalog-drive").click();
  await driver.getByLabel("Make").fill("Skoda");
  await driver.getByLabel("Model").fill("Octavia");
  await driver.getByLabel("Colour").fill("Grey");
  await driver.getByLabel("Plate").fill("WX 12345");
  await driver.getByRole("button", { name: "Save" }).click();
  await driver.getByTestId("toggle-online").click();
  await expect(driver.getByTestId("driver-state")).toHaveText("Online");
}

/** Rider on the Ride screen with a destination set. */
async function ridePlanned(rider: Page) {
  await expect(rider.getByTestId("pickup-field")).toContainText("My location");
  const box = (await rider.locator(".map").boundingBox())!;
  await rider.mouse.click(box.x + box.width / 2 + 100, box.y + 180, { button: "right" });
  await expect(rider.getByTestId("fare")).toContainText("PLN");
}

test("2.26: the driver on the way taps +10 and the rider sees it", async ({ context }) => {
  await isolate(context);
  const driver = await context.newPage();
  const rider = await context.newPage();
  await goOnline(driver);
  await onboard(rider, "Ola");
  await rider.getByTestId("start-siosia").click();
  await rider.getByTestId("catalog-ride").click();
  await ridePlanned(rider);
  await rider.getByTestId("request-ride").click();
  await driver.getByTestId("accept-offer").click();
  await expect(driver.getByTestId("trip-status")).toContainText("Head to the pickup");

  await driver.getByRole("button", { name: "Running about 10 minutes late" }).click();
  await expect(driver.getByTestId("late-known")).toHaveText("Ola knows: about 10 min late");
  await expect(driver.getByTestId("late-10")).toHaveAttribute("aria-pressed", "true");
  await expect(rider.getByTestId("driver-late")).toContainText("Adam is running about 10 min late");

  // It ends by itself when the driver arrives.
  await driver.getByTestId("arrived").click();
  await expect(driver.getByTestId("running-late")).toHaveCount(0);
  await expect(rider.getByTestId("driver-late")).toHaveCount(0);
});

test("2.26: two asks are shown one after the other", async ({ context }) => {
  await isolate(context);
  const driver = await context.newPage();
  await goOnline(driver);
  const rider = await context.newPage();
  await onboard(rider, "Ola");
  await rider.getByTestId("start-siosia").click();
  await rider.getByTestId("catalog-ride").click();

  for (const hours of [3, 6]) {
    await ridePlanned(rider);
    await rider.getByTestId("when-later").click();
    const d = new Date(Date.now() + hours * 3600_000);
    const p = (n: number) => String(n).padStart(2, "0");
    await rider.getByTestId("later-at").fill(`${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:00`);
    await rider.getByTestId("book-ride").click();
    await expect(rider.getByTestId("booked-notice")).toContainText("Booked for");
  }

  await driver.getByTestId("open-bookings").click();
  await expect(driver.getByTestId("open-booking")).toHaveCount(2);
  await driver.getByTestId("take-booking").first().click();
  await expect(driver.getByTestId("my-booking")).toHaveCount(1);
  await driver.getByTestId("take-booking").first().click();
  await expect(driver.getByTestId("my-booking")).toHaveCount(2);

  await rider.getByTestId("my-bookings-link").click();
  await expect(rider.getByTestId("booking")).toHaveCount(2);
  for (const i of [0, 1]) {
    const card = rider.getByTestId("booking").nth(i);
    await card.getByTestId("ride-time-change").click();
    await rider.getByTestId("ride-time-slider").fill("10");
    await rider.getByTestId("ride-time-send").click();
    await expect(card.getByTestId("ride-time-waiting")).toBeVisible();
  }

  const ask = driver.getByTestId("ride-time-card");
  await expect(ask.getByTestId("ride-time-more")).toHaveText("1 more waiting");
  const first = await ask.getByTestId("ride-time-times").textContent();
  await driver.getByTestId("ride-time-card-accept").click();
  await expect(ask.getByTestId("ride-time-times")).not.toHaveText(first!);
  await expect(ask.getByTestId("ride-time-more")).toHaveCount(0);
  await driver.waitForTimeout(600); // a card that just replaced another ignores taps for half a second
  await driver.getByTestId("ride-time-card-accept").click();
  await expect(ask).toBeHidden();
});

for (const locale of ["en-GB", "pl-PL"])
  test(`2.26: "Keep the screen on" stays in its pill and clear of the bell (${locale})`, async ({ browser }) => {
    const context = await browser.newContext({ locale, viewport: { width: 390, height: 740 }, geolocation: { latitude: 52.2297, longitude: 21.0122 }, permissions: ["geolocation"] });
    await isolate(context);
    const page = await context.newPage();
    await page.goto("/?launch=0&robots=0&siosia=0");
    await page.locator("input").first().fill("Ola");
    await page.locator("button.btn-primary").first().click();
    await page.getByTestId("start-siosia").click();
    await page.getByTestId("catalog-ride").click();
    await page.locator(".topbar-check").waitFor();
    await page.addStyleTag({ content: ".badge-demo { display: none !important; }" }); // only the demo has it
    for (const width of [320, 360, 375, 390]) {
      await page.setViewportSize({ width, height: 740 });
      const m = await page.evaluate(() => {
        const box = (s: string) => document.querySelector(s)!.getBoundingClientRect();
        const range = document.createRange();
        range.selectNodeContents(document.querySelector(".topbar-check span")!);
        return { text: range.getBoundingClientRect().right, pill: box(".topbar-check").right, bell: box(".topbar .bell").left, tall: box(".topbar-check").height };
      });
      expect(m.text, `text in pill at ${width}`).toBeLessThanOrEqual(m.pill);
      expect(m.pill, `pill clear of the bell at ${width}`).toBeLessThanOrEqual(m.bell);
      expect(m.tall, `target at ${width}`).toBeGreaterThanOrEqual(44);
      if (process.env.SHOTS && width < 375) await page.screenshot({ path: `${process.env.SHOTS}/pill-${locale}-${width}.png`, clip: { x: 0, y: 0, width, height: 140 } });
    }
    await context.close();
  });

/** FR-427: the header's buttons are all on screen and full size; its title is not cut. */
async function headerFits(page: Page, width: number, what: string) {
  const head = page.locator(".panel-head, .page-head").last();
  await expect(head, what).toBeVisible();
  const measured = await head.evaluate((h) => {
    const title = h.querySelector("h1, h2")!;
    return {
      buttons: [...h.querySelectorAll("button")].map((b) => {
        const r = b.getBoundingClientRect();
        return { left: r.left, right: r.right, width: r.width, height: r.height };
      }),
      clipped: title.scrollWidth - title.clientWidth,
      titleRight: title.getBoundingClientRect().right,
      page: document.documentElement.scrollWidth,
      oneWord: !/\s/.test(title.textContent!.trim()),
      lines: Math.round(title.getBoundingClientRect().height / parseFloat(getComputedStyle(title).lineHeight || "0"))
    };
  });
  expect(measured.buttons.length, what).toBeGreaterThan(1);
  for (const b of measured.buttons) {
    expect(b.left, what).toBeGreaterThanOrEqual(0);
    expect(b.right, `${what}: last button's right edge`).toBeLessThanOrEqual(width);
    expect(Math.min(b.width, b.height), what).toBeGreaterThanOrEqual(43.5);
  }
  expect(measured.clipped, `${what}: title cut`).toBeLessThanOrEqual(0);
  if (measured.oneWord) expect(measured.lines, `${what}: a single word broke in two`).toBe(1);
  expect(measured.titleRight, what).toBeLessThanOrEqual(width);
  expect(measured.page, `${what}: the page scrolls sideways`).toBeLessThanOrEqual(width);
}

for (const lang of [
  { locale: "en-GB", nickname: "Nickname", next: "Continue" },
  { locale: "pl-PL", nickname: "Pseudonim", next: "Dalej" }
]) {
  test.describe(`headers, ${lang.locale}`, () => {
    test.use({ locale: lang.locale });
    for (const width of [320, 360, 375]) {
      test(`2.26: they fit ${width} px`, async ({ context, page }) => {
        await isolate(context);
        await page.setViewportSize({ width, height: 700 });
        await page.goto("/?launch=0&robots=0&siosia=0");
        await page.getByLabel(lang.nickname).fill("Aleksandra");
        await page.getByRole("button", { name: lang.next }).click();
        await expect(page.getByTestId("start-siosia")).toBeVisible();

        for (const open of ["planned", "siosia", "history", "family", "account", "report", "settle"]) {
          await page.goto(`/?launch=0&robots=0&siosia=0&open=${open}`);
          await headerFits(page, width, `${open} ${lang.locale} ${width}`);
        }

        // Screens with no link of their own: the request form, the appointment, Messages.
        const fits = (name: string) => headerFits(page, width, `${name} ${lang.locale} ${width}`);
        await page.goto("/?launch=0&robots=0&siosia=0&open=siosia");
        await page.getByTestId("catalog-childcare").click();
        await fits("request");
        await page.getByTestId("request-place-here").click();
        await page.getByTestId("request-send").click();
        await page.getByTestId("planned").waitFor();
        await page.getByTestId("open-request").or(page.getByTestId("planned-appointment")).first().click();
        await fits("appointment");
        await page.goto("/?launch=0&robots=0&siosia=0&open=planned");
        await page.locator(".page-head .msgs button").click();
        await fits("messages");
      });
    }
  });
}
