// One number can be written many ways: "0803 000 0015", "+234 803 000 0015",
// "8030000015". This gives the part that is always there: the ten digits after
// the 0 or the +234. Numbers from other countries keep all their digits.
const phoneKey = (value) => String(value || "").replace(/\D/g, "").replace(/^(234)?0?(?=\d{10}$)/, "");

// The same, for a column in the database.
const phoneKeyOf = (column) =>
  `regexp_replace(regexp_replace(${column}, '[^0-9]', '', 'g'), '^(234)?0?(?=[0-9]{10}$)', '')`;

module.exports = { phoneKey, phoneKeyOf };
