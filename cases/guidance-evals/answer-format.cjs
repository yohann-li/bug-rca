const isObject = (value) =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const pointer = (segments) =>
  segments
    .map(
      (part) => '/' + String(part).replaceAll('~', '~0').replaceAll('/', '~1'),
    )
    .join('');

// The packets use only objects, arrays, strings, integers and enums.
function inspectAnswer(schema, answer) {
  const violations = [];
  function visit(rule, value, segments) {
    const reject = (code, path = segments) =>
      violations.push({ path: pointer(path), code });
    if (rule.type === 'object') {
      if (!isObject(value)) return reject('expected_object');
      for (const key of rule.required) {
        const child = [...segments, key];
        if (!Object.hasOwn(value, key)) reject('required', child);
        else visit(rule.properties[key], value[key], child);
      }
      for (const key of Object.keys(value)) {
        if (!Object.hasOwn(rule.properties, key))
          reject('unexpected_field', [...segments, key]);
      }
    } else if (rule.type === 'array') {
      if (!Array.isArray(value)) return reject('expected_array');
      if (
        (rule.minItems !== undefined && value.length < rule.minItems) ||
        (rule.maxItems !== undefined && value.length > rule.maxItems)
      )
        return reject('invalid_array_length');
      value.forEach((item, index) =>
        visit(rule.items, item, [...segments, index]),
      );
    } else if (rule.type === 'integer') {
      if (!Number.isSafeInteger(value) || value < rule.minimum)
        reject('invalid_integer');
    } else if (typeof value !== 'string') reject('expected_string');
    else if (rule.enum && !rule.enum.includes(value)) reject('invalid_enum');
  }

  visit(schema, answer, []);
  return {
    format: { passed: violations.length === 0, violations },
    canScore(...segments) {
      const field = pointer(segments);
      return violations.every(
        ({ path }) =>
          path !== field &&
          !field.startsWith(path + '/') &&
          !path.startsWith(field + '/'),
      );
    },
  };
}

module.exports = { inspectAnswer };
