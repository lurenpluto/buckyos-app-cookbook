export const stars = {
  key: "journey/stars.json",
  maxBytes: 4096,
  validate(doc) {
    return doc.schema === 1 && Object.keys(doc).length === 3 &&
      [doc.grove, doc.harbor].every(n => Number.isInteger(n) && n >= 0 && n <= 3)
  },
  merge({ local, remote }) {
    return {
      schema: 1,
      grove: Math.max(local.grove, remote.grove),
      harbor: Math.max(local.harbor, remote.harbor),
    }
  },
}
