const assert = require("node:assert/strict");
const test = require("node:test");
const { bookingDemand, forecast } = require("../../src/kakudo/js/shipping/inventory.js");

function local(stock, dates = {}) {
  return { stock: [stock], cutoffDay: 0, departureDay: 1, portArrivalDay: 2, arrivalDay: 3, horizonDay: 5,
    useForDemand: true, ...dates };
}

function partForecast(settings, units, unitsPerPack = 6) {
  return forecast(settings, [{ id: "P1", unitsPerPack }], [{ units }]).rows[0];
}

test("arrival stock is used before consumption that day, including on the last day", () => {
  const settings = local({ onHand: 12, dailyUse: 4 });
  assert.deepEqual(bookingDemand(settings), [{ minimum: 12, target: 12 }]);
  const row = partForecast(settings, 12);
  assert.equal(row.withoutShipmentFirstShortDay, 3);
  assert.equal(row.firstShortDay, null);
  assert.equal(row.shortDays, 0);
  assert.equal(row.closing, 0);
  assert.deepEqual(row.recommendations, []);
  assert.equal(partForecast(settings, 11).firstShortDay, 5);
});

test("a late shipment requires a bridge and rounded cartons carry over to the next recommendation", () => {
  const settings = local({ onHand: 7, dailyUse: 4 });
  const row = partForecast(settings, 6);
  assert.equal(row.firstShortDay, 1);
  assert.equal(row.shortUnits, 11);
  assert.equal(row.shortDays, 4);
  assert.deepEqual(row.shortages, [{ fromDay: 1, throughDay: 2, units: 5 }, { fromDay: 4, throughDay: 5, units: 6 }]);
  assert.deepEqual(row.recommendations, [
    { kind: "bridge", needDay: 1, shipByDay: -1, cutoffByDay: -2, requiredUnits: 5, packs: 1, shippedUnits: 6 },
    { kind: "throughHorizon", needDay: 4, shipByDay: 2, cutoffByDay: 1, requiredUnits: 5, packs: 1, shippedUnits: 6 },
  ]);
  assert.deepEqual(bookingDemand(settings), [{ minimum: 12, target: 12 }]);
});

test("zero usage and a shipment arriving beyond the end date are handled without spurious receipts", () => {
  assert.deepEqual(partForecast(local({ onHand: 0, dailyUse: 0 }), 6).recommendations, []);
  const settings = local({ onHand: 7, dailyUse: 4 }, { horizonDay: 2 });
  const row = partForecast(settings, 60);
  assert.equal(row.shortUnits, 5);
  assert.equal(row.closing, 0);
  assert.deepEqual(row.recommendations, [
    { kind: "throughHorizon", needDay: 1, shipByDay: -1, cutoffByDay: -2, requiredUnits: 5, packs: 1, shippedUnits: 6 },
  ]);
  assert.deepEqual(bookingDemand(settings), [{ minimum: 0, target: 0 }]);
});

test("a part can run out at the beginning of the first day even when a shipment is planned", () => {
  const settings = local({ onHand: 0, dailyUse: 4 }, { horizonDay: 0 });
  const row = partForecast(settings, 0);
  assert.equal(row.firstShortDay, 0);
  assert.equal(row.shortUnits, 4);
  assert.equal(row.recommendations[0].needDay, 0);
  assert.equal(row.recommendations[0].shipByDay, -2);
});
