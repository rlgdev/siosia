import { expect, test, type BrowserContext, type Page } from "@playwright/test";

// Siosia 2.25 on the mock backend (FR-419–422): a driver with a ride leaves Drive, stays online, and the
// two agree another pickup time — the rider asks +10 min on the slider, the driver accepts from the card
// on Planned; the driver proposes, the rider accepts; back over the bar, the ride is finished.

async function isolate(context: BrowserContext) {
  await context.route(/router\.project-osrm\.org|nominatim\.openstreetmap\.org|tile\.openstreetmap\.org/, (r) => r.abort());
}

async function onboard(page: Page, nick: string) {
  await page.goto("/?launch=0&robots=0&siosia=0");
  await page.getByLabel("Nickname").fill(nick);
  await page.getByRole("button", { name: "Continue" }).click();
  await expect(page.getByRole("heading", { name: `Hi, ${nick}` })).toBeVisible();
}

const bookedFor = async (page: Page) => (await page.getByTestId("booked-for").textContent())!.match(/\d{2}:\d{2}/)![0];

test("2.25: the driver roams with a ride, and both agree another pickup time", async ({ context }) => {
  await isolate(context);
  const driver = await context.newPage();
  const rider = await context.newPage();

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

  await onboard(rider, "Ola");
  await rider.getByTestId("start-siosia").click();
  await rider.getByTestId("catalog-ride").click();
  await expect(rider.getByTestId("pickup-field")).toContainText("My location");
  const box = (await rider.locator(".map").boundingBox())!;
  await rider.mouse.click(box.x + box.width / 2 + 100, box.y + 180, { button: "right" });
  await expect(rider.getByTestId("fare")).toContainText("PLN");
  await rider.getByTestId("request-ride").click();
  await driver.getByTestId("accept-offer").click();
  await expect(driver.getByTestId("trip-status")).toContainText("Head to the pickup");

  // The driver looks around: ← to the start screen, then Planned; still online, the bar says what is on.
  await driver.getByTestId("back-home").click();
  await expect(driver.getByTestId("drive-bar")).toContainText("Ola");
  await driver.getByTestId("start-planned").click();
  await expect(driver.getByTestId("planned-active-ride")).toBeVisible();
  await expect(driver.getByTestId("sharing-banner")).toContainText("driver");

  // The rider asks for 10 minutes later.
  await rider.getByTestId("ride-time-change").click();
  await rider.getByTestId("ride-time-slider").fill("10");
  await expect(rider.getByTestId("ride-time-live")).toContainText("10 min later");
  const wanted = (await rider.getByTestId("ride-time-live").textContent())!.match(/→ (\d{2}:\d{2})/)![1];
  await rider.getByTestId("ride-time-send").click();
  await expect(rider.getByTestId("ride-time-waiting")).toContainText(`Asked for ${wanted}`);

  // The driver answers from the card, on Planned.
  const card = driver.getByTestId("ride-time-card");
  await expect(card).toContainText("Ola asks for a new pickup time");
  await expect(card).toContainText(wanted);
  await driver.getByTestId("ride-time-card-accept").click();
  await expect(card).toBeHidden();
  await expect(driver.getByTestId("planned-active-ride")).toBeVisible();
  await expect(driver.getByTestId("drive-bar")).toContainText(wanted);
  await expect(rider.getByTestId("booked-for")).toContainText(wanted);

  // Back over the bar: the driver proposes 4 minutes earlier, the rider accepts.
  await driver.getByTestId("drive-bar").click();
  await expect(driver.getByTestId("booked-for")).toContainText(wanted);
  await driver.getByTestId("ride-time-change").click();
  await driver.getByTestId("ride-time-slider").fill("-4");
  await expect(driver.getByTestId("ride-time-live")).toContainText("4 min earlier");
  const earlier = (await driver.getByTestId("ride-time-live").textContent())!.match(/→ (\d{2}:\d{2})/)![1];
  await driver.getByTestId("ride-time-send").click();
  await expect(driver.getByTestId("ride-time-waiting")).toContainText(`Asked for ${earlier}`);
  await expect(rider.getByTestId("ride-time-card")).toContainText("Adam asks for a new pickup time");
  await rider.getByTestId("ride-time-card-accept").click();
  await expect(rider.getByTestId("booked-for")).toContainText(earlier);
  await expect(driver.getByTestId("booked-for")).toContainText(earlier);
  expect(await bookedFor(rider)).toBe(await bookedFor(driver));

  // The ride goes on to its end.
  await driver.getByTestId("arrived").click();
  await driver.getByTestId("start-trip").click();
  await driver.getByTestId("complete-trip").click();
  await expect(driver.getByTestId("after-ride-title")).toBeVisible();
  await expect(rider.getByTestId("after-ride-title")).toBeVisible();
});
