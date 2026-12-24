const { test, beforeEach } = require("node:test");
const assert = require("node:assert/strict");

const db = require("../src/config/db");
const { approveDistributor, rejectDistributor } = require("../src/modules/distributors/distributor.service");

// Stands in for the database: one person who applied, and the messages
// written to them.
let person;
let messages;
beforeEach(() => {
  person = { id: "row-1", user_id: "user-1", distributor_type: "sales_rep", approval_status: "pending" };
  messages = [];
  const query = async (sql, params) => {
    if (sql.includes("INSERT INTO notifications")) {
      messages.push(params[1]);
      return { rows: [{ id: "message-1" }] };
    }
    if (sql.includes("SET approval_status = 'approved'")) person = { ...person, approval_status: "approved" };
    if (sql.includes("SET approval_status = 'rejected'")) {
      if (person.approval_status === "rejected") return { rows: [] };
      person = { ...person, approval_status: "rejected" };
    }
    return { rows: params?.includes("row-1") ? [person] : [] };
  };
  db.query = query;
  db.pool.connect = async () => ({ query, release() {} });
});

test("tapping Approve four times tells them once", async () => {
  for (let i = 0; i < 4; i++) {
    const answer = await approveDistributor("row-1");
    assert.equal(answer.approval_status, "approved");
  }
  assert.deepEqual(messages, ["distributor_approved"]);
});

test("tapping Reject twice tells them once", async () => {
  await rejectDistributor("row-1");
  const answer = await rejectDistributor("row-1");
  assert.equal(answer.approval_status, "rejected");
  assert.deepEqual(messages, ["distributor_rejected"]);
});

test("somebody approved after being turned down hears about both", async () => {
  await rejectDistributor("row-1");
  await approveDistributor("row-1");
  assert.deepEqual(messages, ["distributor_rejected", "distributor_approved"]);
});

test("an account that doesn't exist is still an error", async () => {
  await assert.rejects(approveDistributor("nobody"), { statusCode: 404 });
  await assert.rejects(rejectDistributor("nobody"), { statusCode: 404 });
  assert.deepEqual(messages, []);
});
