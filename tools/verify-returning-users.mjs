#!/usr/bin/env node

import assert from "node:assert/strict";
import dashboard from "../assets/copilot-dashboard.js";

const { generateReturningSeries, returningPercentages } = dashboard;
const weeklyTimeline = [
  { label: "2025-W01", date: new Date("2025-01-05T00:00:00Z"), returningUsers: new Set(["A", "B"]) },
  { label: "2025-W02", date: new Date("2025-01-12T00:00:00Z"), returningUsers: new Set(["A", "C"]) },
  { label: "2025-W05", date: new Date("2025-02-02T00:00:00Z"), returningUsers: new Set(["B", "D"]) },
  { label: "2025-W06", date: new Date("2025-02-09T00:00:00Z"), returningUsers: new Set(["A", "D"]) }
];

// The first period supplies the comparison cohort and has no point of its own.
// B returns in February but was absent from the immediately preceding week.
const weekly = generateReturningSeries({ weeklyTimeline }, "weekly");
assert.deepEqual(weekly.keys, ["2025-W02", "2025-W05", "2025-W06"]);
assert.deepEqual(weekly.totals, [2, 2, 2]);
assert.deepEqual(weekly.returningCounts, [1, 0, 1]);
assert.deepEqual(returningPercentages(weekly), [50, 0, 50]);

// Deduplicate within each calendar month before comparing adjacent months.
const monthly = generateReturningSeries({ weeklyTimeline }, "monthly");
assert.deepEqual(monthly.keys, ["2025-02"]);
assert.deepEqual(monthly.totals, [3]);
assert.deepEqual(monthly.returningCounts, [2]);
assert.equal(returningPercentages(monthly)[0].toFixed(1), "66.7");

const emptyWeek = generateReturningSeries({
  periods: [weeklyTimeline[0], { label: "2025-W02", returningUsers: new Set() }]
}, "weekly");
assert.deepEqual(returningPercentages(emptyWeek), [0]);
console.log("PASS verify-returning-users");
