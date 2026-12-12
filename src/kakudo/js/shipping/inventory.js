const destinationInventory = (() => {
  "use strict";

  function coverage(onHand, dailyUse, start, end) {
    const shortUnits = Math.max(0, (end - start) * dailyUse - onHand);
    const firstShortDay = shortUnits ? start + Math.floor(onHand / dailyUse) : null;
    return { closing: Math.max(0, onHand - (end - start) * dailyUse), firstShortDay, shortUnits,
      shortDays: firstShortDay === null ? 0 : end - firstShortDay };
  }

  function bookingDemand(local) {
    return local.stock.map(({ onHand, dailyUse }) => {
      if (local.arrivalDay > local.horizonDay) return { minimum: 0, target: 0 };
      const remaining = coverage(onHand, dailyUse, 0, local.arrivalDay).closing;
      const required = coverage(remaining, dailyUse, local.arrivalDay, local.horizonDay + 1).shortUnits;
      return { minimum: required, target: required };
    });
  }

  function shipmentPlan(part, stock, local, loaded) {
    const { onHand, dailyUse } = stock;
    const { arrivalDay, departureDay, cutoffDay, horizonDay } = local;
    const end = horizonDay + 1;
    const before = coverage(onHand, dailyUse, 0, end);
    const arrivesInTimeWindow = loaded > 0 && arrivalDay <= horizonDay;
    const recommendations = [];

    function recommend(segment, kind) {
      if (!segment.shortUnits) return 0;
      const packs = Math.ceil(segment.shortUnits / part.unitsPerPack);
      const shippedUnits = packs * part.unitsPerPack;
      if (!Number.isSafeInteger(shippedUnits)) throw new Error(`${part.id}の追加補充の梱包数が計算範囲を超えています。`);
      recommendations.push({ kind, needDay: segment.firstShortDay,
        shipByDay: segment.firstShortDay - (arrivalDay - departureDay),
        cutoffByDay: segment.firstShortDay - (arrivalDay - cutoffDay), requiredUnits: segment.shortUnits, packs, shippedUnits });
      return shippedUnits;
    }

    // Use the actual loaded shipment once. A bridge shipment covers only the days before it arrives.
    const split = arrivesInTimeWindow ? arrivalDay : end;
    const early = coverage(onHand, dailyUse, 0, split);
    const bridge = recommend(early, arrivesInTimeWindow ? "bridge" : "throughHorizon");
    const atArrival = early.closing + (arrivesInTimeWindow ? loaded : 0);
    const late = coverage(atArrival, dailyUse, split, end);
    if (arrivesInTimeWindow) {
      const excess = bridge - early.shortUnits;
      const afterBridge = atArrival + excess;
      if (!Number.isSafeInteger(afterBridge)) throw new Error(`${part.id}の補充後の在庫が計算範囲を超えています。`);
      recommend(coverage(afterBridge, dailyUse, split, end), "throughHorizon");
    }

    return { partId: part.id, onHand, dailyUse, loaded, withoutShipmentFirstShortDay: before.firstShortDay,
      firstShortDay: early.firstShortDay ?? late.firstShortDay, shortUnits: early.shortUnits + late.shortUnits,
      shortDays: early.shortDays + late.shortDays, closing: late.closing,
      shortages: [{ span: early, end: split }, { span: late, end }].flatMap(({ span, end: limit }) => (
        span.firstShortDay === null ? [] : [{ fromDay: span.firstShortDay, throughDay: limit - 1, units: span.shortUnits }]
      )), recommendations };
  }

  function forecast(local, parts, demand) {
    if (!local) return null;
    const rows = parts.map((part, index) => {
      const stock = local.stock[index];
      if (!Number.isSafeInteger(stock.onHand + demand[index].units)) {
        throw new Error(`${part.id}の現地在庫と積載数の合計が計算範囲を超えています。`);
      }
      return shipmentPlan(part, stock, local, demand[index].units);
    });
    return { departureDay: local.departureDay, portArrivalDay: local.portArrivalDay, arrivalDay: local.arrivalDay,
      horizonDay: local.horizonDay, useForDemand: local.useForDemand, rows };
  }

  return { bookingDemand, forecast };
})();

if (typeof module === "object" && module.exports) module.exports = destinationInventory;
else ((globalThis.Kakudo ??= {}).shipping ??= {}).inventory = destinationInventory;
