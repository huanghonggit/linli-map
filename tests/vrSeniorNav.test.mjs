import test from "node:test";
import assert from "node:assert/strict";
import {
  planLocalStreetRoute,
  computeSeniorRouteGuidance,
  pickSeniorQuickDestinations,
  buildSeniorVoicePrompt,
} from "../src/immersive/vrSeniorNav.js";

test("pickSeniorQuickDestinations ranks nearest real home, pharmacy, market, bus, and clinic accurately", () => {
  const origin = { x: 300, z: 0 };
  const pois = [
    { id: "r1", name: "瑞和路", type: "road", x: 302, z: 0 },
    { id: "s_far", name: "远方大药房", type: "pharmacy", x: 900, z: 0 },
    { id: "s_near", name: "益丰大药房", type: "pharmacy", pal: "green", x: 360, z: 10 },
    { id: "m_far", name: "宏大超市", type: "market", x: 700, z: 50 },
    { id: "m_near", name: "吉祥里生鲜超市", type: "market", pal: "red", x: 340, z: -25 },
    { id: "b_far", name: "周东南路远站", type: "bus", x: 820, z: 40 },
    { id: "b_near", name: "瑞和路瑞浦路站", type: "bus", x: 315, z: 18 },
    { id: "c_near", name: "瑞和苑社区居民委员会", type: "civic", x: 255, z: 12 },
    { id: "c_hosp", name: "航头社区卫生服务中心", type: "hospital", x: 640, z: -80 },
    { id: "g_home", name: "瑞和苑·东门", type: "gate", x: 319, z: 12 },
    { id: "side", name: "42号楼·东南侧楼", type: "building", x: 301, z: 1 },
  ];

  const picked = pickSeniorQuickDestinations(pois, origin);
  assert.equal(picked.home?.name, "瑞和苑·东门");
  assert.equal(picked.pharmacy?.name, "益丰大药房");
  assert.equal(picked.pharmacy?.distance, Math.round(Math.hypot(60, 10)));
  assert.equal(picked.market?.name, "吉祥里生鲜超市");
  assert.equal(picked.bus?.name, "瑞和路瑞浦路站");
  assert.equal(picked.clinic?.name, "瑞和苑社区居民委员会");
});

test("computeSeniorRouteGuidance emits fascia color landmark cues, offScreenTurn, and routeSummary", () => {
  const chunks = [
    {
      roads: [
        { n: "瑞和路", c: 2, w: 8, p: [[0, 0], [100, 0]] }, // East
        { n: "周东南路", c: 2, w: 10, p: [[100, 0], [100, -100]] }, // North (left turn)
      ],
    },
  ];
  const planned = planLocalStreetRoute(chunks, { x: 0, z: 0 }, { x: 100, z: -100 }, null);
  const fasciaShop = {
    id: "sh_yifeng",
    name: "益丰大药房",
    type: "pharmacy",
    pal: "green",
    x: 96,
    z: 6,
  };

  // Facing East (+PI/2) at x=65 (35m before corner) -> aligned
  const aligned = computeSeniorRouteGuidance({
    localRoute: planned.localPoints,
    routeCumulative: planned.cumulative,
    routeSteps: planned.steps,
    targetName: "瑞和苑·东门",
    playerX: 65,
    playerZ: 0,
    playerYaw: Math.PI / 2,
    nearbyPois: [fasciaShop],
  });
  assert.equal(aligned.offScreenTurn, "");
  assert.equal(aligned.landmarkCue, "路口旁认准绿招牌「益丰大药房」");
  assert.equal(aligned.routeSummary.turnCount, 1);
  assert.ok(aligned.routeSummary.totalDistanceM >= 190 && aligned.routeSummary.totalDistanceM <= 210);
  assert.ok(aligned.routeSummary.landmarks.includes("益丰大药房"));

  // Facing North (0) while route goes East (+PI/2) -> target is +90 deg to the right -> offScreenTurn = "right"
  const needRight = computeSeniorRouteGuidance({
    localRoute: planned.localPoints,
    routeCumulative: planned.cumulative,
    routeSteps: planned.steps,
    targetName: "瑞和苑·东门",
    playerX: 20,
    playerZ: 0,
    playerYaw: 0,
    nearbyPois: [fasciaShop],
  });
  assert.equal(needRight.offScreenTurn, "right");

  // Facing South (PI) while route goes East (+PI/2) -> target is -90 deg to the left -> offScreenTurn = "left"
  const needLeft = computeSeniorRouteGuidance({
    localRoute: planned.localPoints,
    routeCumulative: planned.cumulative,
    routeSteps: planned.steps,
    targetName: "瑞和苑·东门",
    playerX: 20,
    playerZ: 0,
    playerYaw: Math.PI,
    nearbyPois: [fasciaShop],
  });
  assert.equal(needLeft.offScreenTurn, "left");

  // Facing West (-PI/2) while route goes East (+PI/2) -> 180 deg behind -> offScreenTurn = "behind"
  const needBehind = computeSeniorRouteGuidance({
    localRoute: planned.localPoints,
    routeCumulative: planned.cumulative,
    routeSteps: planned.steps,
    targetName: "瑞和苑·东门",
    playerX: 20,
    playerZ: 0,
    playerYaw: -Math.PI / 2,
    nearbyPois: [fasciaShop],
  });
  assert.equal(needBehind.offScreenTurn, "behind");
});

test("buildSeniorVoicePrompt produces reassuring turn, landmark, off-screen, and arrival voice cues", () => {
  const turnMsg = buildSeniorVoicePrompt({
    arrived: false,
    wrongWay: false,
    offScreenTurn: "",
    turnAction: "left",
    nextTurnDist: 30,
    instruction: "前方 30 米 · 向左转，走周东南路",
    landmarkCue: "路口旁认准绿招牌「益丰大药房」",
    seniorMinutes: 3,
    targetName: "瑞和苑·东门",
  });
  assert.ok(turnMsg.includes("向左转"));
  assert.ok(turnMsg.includes("绿招牌「益丰大药房」"));

  const behindMsg = buildSeniorVoicePrompt({
    arrived: false,
    wrongWay: true,
    offScreenTurn: "behind",
    headingDiffDeg: 175,
    landmarkCue: "",
    seniorMinutes: 3,
    targetName: "瑞和苑·东门",
  });
  assert.ok(behindMsg.includes("身后") && behindMsg.includes("对准箭头"));

  const straightMsg = buildSeniorVoicePrompt({
    arrived: false,
    wrongWay: false,
    offScreenTurn: "",
    turnAction: "straight",
    nextTurnDist: 140,
    instruction: "沿脚下绿色箭头直走 · 距终点 180 米",
    landmarkCue: "沿途经过红招牌「吉祥里生鲜超市」",
    seniorMinutes: 3,
    targetName: "瑞和苑·东门",
  });
  assert.ok(straightMsg.includes("吉祥里生鲜超市") && straightMsg.includes("3 分钟"));

  const arrivedMsg = buildSeniorVoicePrompt({
    arrived: true,
    targetName: "瑞和苑·东门",
  });
  assert.ok(arrivedMsg.includes("已到达瑞和苑·东门附近"));
});
