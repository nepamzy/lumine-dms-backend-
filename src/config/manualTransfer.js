// Manual bank-transfer mode. While on (the default), Paystack is cut off
// completely: no checkout, the webhook and "recheck" are ignored, and the
// background reconciler does nothing — so a payment that really went
// through can never be flipped to "failed" by Paystack. Buyers transfer to
// the account below and an admin confirms each one by hand.
// Set MANUAL_TRANSFER_MODE=false to bring Paystack back.
function isManualTransferMode() {
  return String(process.env.MANUAL_TRANSFER_MODE || "true").toLowerCase() !== "false";
}

function getBankDetails() {
  return {
    accountNumber: process.env.MANUAL_BANK_ACCOUNT_NUMBER || "1312719806",
    accountName: process.env.MANUAL_BANK_ACCOUNT_NAME || "MEND-JEET",
    bankName: process.env.MANUAL_BANK_NAME || "ZENITH BANK",
  };
}

module.exports = { isManualTransferMode, getBankDetails };
