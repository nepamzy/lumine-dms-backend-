const { phoneKey } = require("./phone");

// Which account a sign-in or password request is about: the email address, or
// the phone number however it's written. Empty when the request names none.
function accountOf(req) {
  const typed = String(req.body?.email || req.body?.phone || "").trim().toLowerCase();
  return (!typed.includes("@") && phoneKey(typed)) || typed;
}

module.exports = accountOf;
