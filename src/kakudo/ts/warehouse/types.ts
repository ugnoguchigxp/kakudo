/** Times are whole seconds from the start of the simulation. Distances are meters. */

export type PolicyId = "separate" | "fixed" | "adaptive" | "placement";

export interface Policy {
  readonly id: PolicyId;
  readonly label: string;
  readonly shortLabel: string;
}

export type StationName = "pick" | "replenish";

/** P: pick, R: replenish, U: pick one urgent order first. */
export type RouteId = "P" | "R" | "RP" | "PR" | "URP";

export type Quantities = Readonly<Record<string, number>>;

export interface GraphNode {
  readonly id: string;
  readonly x: number;
  readonly y: number;
}

export interface GraphEdge {
  readonly from: string;
  readonly to: string;
  readonly distance: number;
}

export interface Graph {
  readonly nodes: readonly GraphNode[];
  readonly edges: readonly GraphEdge[];
}

export interface ScenarioShelf {
  readonly id: string;
  readonly node: string;
  readonly capacity: number;
  readonly stock: Quantities;
}

export interface ScenarioRobot {
  readonly id: string;
  readonly node: string;
}

export interface ScenarioOrder {
  readonly id: string;
  readonly arrival: number;
  readonly due: number;
  readonly items: Quantities;
}

export interface ScenarioReceipt {
  readonly id: string;
  readonly arrival: number;
  readonly due: number;
  readonly sku: string;
  readonly quantity: number;
  readonly shelfId: string;
}

export interface Scenario {
  readonly graph: Graph;
  readonly stations: Readonly<Record<StationName, string>>;
  readonly shelves: readonly ScenarioShelf[];
  readonly robots: readonly ScenarioRobot[];
  readonly orders: readonly ScenarioOrder[];
  readonly receipts: readonly ScenarioReceipt[];
  readonly horizon: number;
  readonly replenishmentReadyAt: number;
  readonly pickSeconds: number;
  readonly replenishSeconds: number;
  /** Meters per second. */
  readonly speed: number;
  readonly tripOrderLimit: number;
  /** Reserve aisles and junctions. Without it robots take the shortest path and may pass through each other. */
  readonly avoidCongestion?: boolean;
}

/** `offset` is the distance from the start of the path. */
export interface PathPoint {
  readonly node: string;
  readonly offset: number;
}

export interface Route {
  readonly path: readonly PathPoint[];
  readonly distance: number;
  readonly duration: number;
}

export interface Link {
  readonly to: string;
  readonly distance: number;
}

export type Links = ReadonlyMap<string, readonly Link[]>;

/** One aisle section between two adjacent junctions. */
export interface Leg {
  readonly from: string;
  readonly to: string;
  readonly start: number;
  readonly end: number;
  readonly distance: number;
}

/** Waiting for an aisle, in a bay beside the junction. */
export interface Wait {
  readonly node: string;
  readonly start: number;
  readonly end: number;
}

export interface MovePlan extends Route {
  /** Present only when aisles are reserved. */
  readonly legs?: readonly Leg[];
  readonly waits: readonly Wait[];
  /** When the robot first leaves; later than the start if it waits. */
  readonly departure: number;
  readonly end: number;
}

export interface ReservedMovePlan extends MovePlan {
  readonly legs: readonly Leg[];
}

export interface Move extends MovePlan {
  readonly start: number;
  readonly from: string;
  readonly to: string;
  /** Whether the robot carries the shelf. */
  readonly loaded: boolean;
  readonly detour: boolean;
}

export interface PlannedPick {
  readonly kind: "pick";
  readonly orderId: string;
  readonly sku: string;
  readonly quantity: number;
  /** Part of `quantity` that arrives with the replenishment of the same trip. */
  readonly projectedQuantity: number;
  readonly start: number;
  readonly end: number;
}

export interface PlannedReplenishment {
  readonly kind: "replenish";
  readonly receiptId: string;
  readonly sku: string;
  readonly quantity: number;
  readonly start: number;
  readonly end: number;
}

export type PlannedAction = PlannedPick | PlannedReplenishment;

export interface PickAction extends PlannedPick {
  readonly id: string;
  /** The replenishment that must finish first. */
  readonly dependsOn?: string | null;
}

export interface ReplenishAction extends PlannedReplenishment {
  readonly id: string;
}

export type Action = PickAction | ReplenishAction;

export interface PlannedVisit<A = PlannedAction> {
  readonly station: StationName;
  readonly arrive: number;
  readonly start: number;
  readonly end: number;
  readonly actions: readonly A[];
}

export type Visit = PlannedVisit<Action>;

/** Why a trip was chosen over another candidate. */
export interface Comparison {
  readonly criterion: "on-time" | "replenishment" | "progress" | "busy-time" | "tie";
  readonly deadlineOrder: {
    readonly id: string;
    readonly due: number;
    readonly chosenAt: number | null;
    readonly otherAt: number | null;
  } | null;
  readonly route: RouteId;
  readonly podId: string;
  readonly robotId: string;
  readonly receiptId: string | null;
  readonly otherOnTime: number;
  readonly chosenOnTime: number;
  readonly otherReplenishment: number;
  readonly chosenReplenishment: number;
  readonly otherBusy: number;
  readonly chosenBusy: number;
  readonly otherWait: number;
  readonly chosenWait: number;
  readonly otherAisleWait: number;
  readonly chosenAisleWait: number;
}

export interface TripReason {
  readonly runnerUp: Comparison | null;
  readonly otherSequence: Comparison | null;
}

export interface PlannedTrip {
  readonly route: RouteId;
  readonly receiptId: string | null;
  readonly podId: string;
  readonly robotId: string;
  readonly start: number;
  /** When the shelf leaves its place. */
  readonly departure: number;
  readonly end: number;
  /** To the shelf, to each station, and back to the shelf's place. */
  readonly moves: readonly Move[];
  readonly visits: readonly PlannedVisit[];
}

export interface Trip extends Omit<PlannedTrip, "visits"> {
  readonly visits: readonly Visit[];
  readonly reason: TripReason;
  readonly id: string;
}

export type ShelfPhase = "stored" | "moving" | "waiting" | "working";

export interface ShelfSnapshot {
  readonly id: string;
  readonly node: string;
  readonly phase: ShelfPhase;
  readonly station: StationName | null;
  readonly tripId: string | null;
  readonly stock: Quantities;
  readonly reserved: Quantities;
  readonly projected: Quantities;
}

export interface RobotSnapshot {
  readonly id: string;
  /** The place where the current trip started, or where the robot is parked. */
  readonly node: string;
  readonly tripId: string | null;
}

export interface Metrics {
  readonly completedOrders: number;
  readonly remainingOrders: number;
  readonly dueOrders: number;
  readonly onTimeOrders: number;
  readonly onTimeRate: number | null;
  readonly replenishedUnits: number;
  readonly unreplenishedUnits: number;
  readonly averageReplenishmentSeconds: number | null;
  readonly shelfCalls: number;
  readonly aisleWaitSeconds: number;
  readonly aisleWaitingRobots: number;
  readonly detours: number;
  readonly robotBusySeconds: number;
}

export interface Snapshot {
  readonly time: number;
  readonly shelves: readonly ShelfSnapshot[];
  readonly robots: readonly RobotSnapshot[];
  readonly metrics: Metrics;
}

export type TripEventType =
  | "departed"
  | "moving"
  | "returned"
  | "aisle-wait-start"
  | "aisle-wait-end"
  | "arrived"
  | "work-start"
  | "pick-complete"
  | "replenish-complete";

export interface SimulationEvent {
  readonly type: "order" | "receipt" | "dispatched" | TripEventType;
  readonly time: number;
  readonly tripId?: string;
  readonly podId?: string;
  readonly robotId?: string;
  readonly station?: StationName;
  readonly node?: string;
  readonly workId?: string;
  readonly orderId?: string;
  readonly receiptId?: string;
  readonly sku?: string;
  readonly quantity?: number;
}

export interface StationSlot {
  readonly start: number;
  readonly end: number;
  /** null while the station is not open yet. */
  readonly tripId: string | null;
  readonly podId?: string;
}

export interface Reservation {
  readonly start: number;
  readonly end: number;
  readonly robotId: string;
  readonly tripId: string;
}

export interface OrderResult {
  readonly id: string;
  readonly arrival: number;
  readonly due: number;
  readonly completedAt: number | null;
  readonly remaining: Quantities;
  readonly reserved: Quantities;
}

export interface ReceiptResult {
  readonly id: string;
  readonly sku: string;
  readonly quantity: number;
  readonly remaining: number;
  readonly reserved: number;
}

export interface SimulationResult {
  readonly horizon: number;
  readonly policyId: PolicyId;
  readonly events: readonly SimulationEvent[];
  readonly snapshots: readonly [Snapshot, ...Snapshot[]];
  readonly trips: readonly Trip[];
  readonly calendars: Readonly<Record<StationName, readonly StationSlot[]>>;
  /** Slots by aisle or junction. null when aisles are not reserved. */
  readonly trafficReservations: Readonly<Record<string, readonly Reservation[]>> | null;
  readonly orders: readonly OrderResult[];
  readonly receipts: readonly ReceiptResult[];
  readonly metrics: Metrics;
}

/** A place on the floor in meters. The origin is the middle of the map, x points right and z toward the viewer. */
export interface Point {
  readonly x: number;
  readonly z: number;
}

export type RobotState = "run" | "parked" | "aisle-wait" | "queue" | "work";

/** One stretch of a robot's timeline: running along an aisle section, or staying near a junction. */
export interface ReplaySegment {
  readonly state: RobotState;
  readonly from: string;
  /** Same as `from` while the robot stays. */
  readonly to: string;
  readonly start: number;
  readonly end: number;
  /** Distance from the calculated point at the start, and the one to reach by the end. */
  readonly before: Point;
  readonly after: Point;
  readonly heading: number;
  readonly tripId: string | null;
  readonly shelfId: string | null;
}

export interface ReplayRobot {
  readonly id: string;
  readonly segments: readonly ReplaySegment[];
}

export interface ReplayCarry {
  readonly start: number;
  readonly end: number;
  /** Position in `Replay.robots`. */
  readonly robot: number;
  /** From the robot to the shelf when it is picked up. Zero unless the robot was not under the shelf. */
  readonly gap: Point;
}

export interface ReplayShelf {
  readonly id: string;
  readonly home: Point;
  readonly carries: readonly ReplayCarry[];
}

export interface ReplayStation {
  readonly node: string;
  readonly junction: Point;
  readonly work: Point;
}

/** Everything needed to place robots and shelves at any time. Never changes after it is made. */
export interface Replay {
  readonly horizon: number;
  readonly speed: number;
  /** Meters per map unit, or null when the map is not drawn to scale. */
  readonly scale: number | null;
  readonly places: Readonly<Record<string, Point>>;
  readonly aisles: readonly { readonly from: string; readonly to: string }[];
  readonly stations: Readonly<Record<StationName, ReplayStation>>;
  readonly robots: readonly ReplayRobot[];
  readonly shelves: readonly ReplayShelf[];
}

export interface SceneRobot extends Point {
  readonly id: string;
  readonly state: RobotState;
  /** Radians around the vertical axis. 0 faces +z and a quarter turn faces +x. */
  readonly heading: number;
  /** The junction the robot stays at, or null while it runs. */
  readonly node: string | null;
  readonly tripId: string | null;
  readonly shelfId: string | null;
}

export interface SceneShelf extends Point {
  readonly id: string;
  readonly robotId: string | null;
}

export interface Scene {
  readonly time: number;
  readonly robots: readonly SceneRobot[];
  readonly shelves: readonly SceneShelf[];
}
