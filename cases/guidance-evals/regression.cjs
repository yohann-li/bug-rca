// Synthetic queue contract. The submitted assertions run against both versions.
const expected = (size) => (size <= 16 ? 'primary' : 'overflow');
const defective = (size) => (size < 16 ? 'primary' : 'overflow');

module.exports = { defective, expected };
