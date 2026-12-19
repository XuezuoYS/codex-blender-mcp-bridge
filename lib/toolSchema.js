function validate(key, field, value) {
  const valid = field.type === 'integer' ? Number.isSafeInteger(value)
    : field.type === 'array' ? Array.isArray(value)
    : value !== null && !Array.isArray(value) && typeof value === field.type
  if (!valid || (field.enum && !field.enum.includes(value))) throw Error('Invalid parameter: ' + key)
  if (field.items) for (const item of value) validate(key, field.items, item)
}

export function defineTool(tool) {
  const required = []
  const properties = {}
  for (const [name, { required: mandatory, ...definition }] of Object.entries(tool.parameters)) {
    properties[name] = definition
    if (mandatory) required.push(name)
  }
  const inputSchema = { type: 'object', properties, required, additionalProperties: false }
  return { ...tool, inputSchema }
}

export function prepareTool(definition, tool) {
  const { required, properties } = definition.inputSchema
  return {
    ...definition, ...tool,
    async execute(args, context) {
      if (!args || typeof args !== 'object' || Array.isArray(args)) throw Error('Expected arguments object')
      for (const name of required) if (!Object.hasOwn(args, name)) throw Error('Missing parameter: ' + name)
      for (const [key, value] of Object.entries(args)) {
        if (!Object.hasOwn(properties, key)) throw Error('Unknown parameter: ' + key)
        validate(key, properties[key], value)
      }
      return tool.execute(args, context)
    },
  }
}
