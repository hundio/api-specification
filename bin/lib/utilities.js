function isLink(linkable) {
  return linkable.and?.[0]?.isLink
}

module.exports = {
  isLink: isLink,
  itselfOrTraverseLink: (linkable) => {
    if (isLink(linkable)) {
      return linkable.and[0].linkTarget
    } else {
      return linkable
    }
  },
  findCustomDomainProperty: (element, propertyName) => {
    return element.customDomainProperties.find(d => d.name.value() == propertyName)
  },
  toSnakeCase: (str) => {
    return str.replace(
      /[A-Z]+/g,
      (match, offset) => (offset > 0 ? "_" : "") + match.toLowerCase()
    )
  },
  toCamelCase: (str) => {
    return str.replace(
      /(^|_)([a-z])/g,
      (_m, _p1, p2) => p2.toUpperCase()
    )
  },
  principalType: (shape) => {
    return shape.graph().types()[0].split("#")[1]
  },
  extractNamedArgv: (argv, name) => {
    const argPrefix = `--${name}=`,
          argIdx = argv.findIndex(arg => arg.startsWith(argPrefix))

    if (argIdx < 0) return

    return argv.splice(argIdx, 1)[0].replace(argPrefix, "")
  }
}
