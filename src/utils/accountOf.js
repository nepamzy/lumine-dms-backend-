// Which account a sign-in or password request is about: the email address or
// phone number typed in. Empty when the request names none.
function accountOf(req) {
  return String(req.body?.email || req.body?.phone || "").trim().toLowerCase();
}

module.exports = accountOf;
