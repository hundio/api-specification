const amf = require("amf-client-js")
const util = require("./utilities")

const principalType = util.principalType

function idBase(id) {
  return id.replace(/#.*/, "")
}

function hoistedId(shape) {
  let name

  if (["NodeShape", "UnionShape"].includes(principalType(shape)))
    name = "/" + shape.name.value()
  else
    name = shape.id.match(/\/[^\/]+\/[^\/]+$/)[0]

  return `${idBase(shape.id)}#/declarations${name}`
}

function commonShapeName(shape) {
  if (isCommon(shape)) {
    return shape.name.value()
  } else if (isCommonMaybe(shape)) {
    let justShape = util.itselfOrTraverseLink(shape.anyOf.find(a => principalType(a) !== "NilShape"))
    return `Maybe(${commonShapeName(justShape)})`
  }
}

function isCommonMaybe(shape) {
  if (principalType(shape) == "UnionShape") {
    return shape.anyOf.length == 2 &&
           !!shape.anyOf.find(a => principalType(a) == "NilShape") &&
           !!shape.anyOf.find(a => isCommon(util.itselfOrTraverseLink(a)))
  } else return false
}

// FIXME: this is required due to a bug in AMF where union customDomainProperties
// overshadow that of an inner shape's
const commonWhitelistHack = [
  "Form/Watchdog/Create",
  "Form::Watchdog::Create",
  "Form/Watchdog/Update",
  "Form/MetricProvider/Create",
  "Form::MetricProvider::Create",
  "Form/MetricProvider/Update",
  "Form::MetricProvider::Update",
  "Services/Watchdog",
  "Services/MetricProvider",
  "Form/Notifier/Create",
  "Form/Notifier/Update",
  "Form/Subscription/Create",
  "Form/Subscription/Update",
  "Channels/Notifier",
  "Channels/Subscription",

  "PagedArray",
]

function isCommon(shape) {
  let shapeName = shape.name.value()
  return commonWhitelistHack.includes(shapeName) || !!shape.customDomainProperties.find((c) => /^(prelude\.)?common$/.test(c.name.value()))
}

function getDiscriminatorJunction(shape) {
  return shape.customDomainProperties.find((c) => /^(prelude\.)?discriminatorJunction$/.test(c.name.value()))
}

function isDiscriminatorJunction(shape) {
  return !!getDiscriminatorJunction(shape)
}

function commonDisplayName(sanitizedName, shape) {
  const convention = util.findCustomDomainProperty(shape, "prelude.naming")?.extension?.value?.value(),
        names = sanitizedName.split("::")

  switch (convention) {
    case "last":
      return names.at(-1)
    case "form":
      return names.at(-2)
    case "subform":
      return names.at(-3)
    default:
    case "first":
      return names[0]
  }
}

const hoistedShapes = {}

function hoistType(resolved, shape) {
  let shapeName = commonShapeName(shape)

  const explicitRef = principalType(shape) == "UnionShape" || shapeName == "PagedArray"

  if (shapeName == "PagedArray") {
    let innerType = shape.properties.find(p => p.name.value() == "data")?.range?.items?.displayName?.value()

    if (!innerType) return shape

    shapeName = innerType + "PagedArray"
  }

  let sanitizedName = shapeName.replace(/\//g, "::")
  let outerRef = shape.linkCopy()

  if (!hoistedShapes[sanitizedName]) {
    shape.withName(sanitizedName)
    recursiveHoistProperties(resolved, shape)
    let newId = hoistedId(shape)
    resolved.withDeclaredElement(shape)
    shape.withId(newId)
    hoistedShapes[sanitizedName] = shape
  }

  // actual link to hoisted shape
  let refLabel = explicitRef ? `#/definitions/${sanitizedName}` : sanitizedName,
      ref = hoistedShapes[sanitizedName].link(refLabel)

  // wrapping shape to allow setting other properties, overriding those ref'd in
  // by ref
  outerRef.withAnd([ref])
  // do not show extraneous namespacing details in displayNames
  outerRef.withDisplayName(commonDisplayName(sanitizedName, shape))
  outerRef.withAnyOf?.([ref])
  outerRef.withDataType?.(shape.dataType.value())

  if (shape.format?.value()) outerRef.withFormat(null)

  return outerRef
}

function hoistPayloadExamples(resolved) {
  resolved.encodes.endPoints.forEach((endPoint) => {
    var path = endPoint.path.value()
    endPoint.operations.forEach((operation) => {
      var method = operation.method.value();

      [operation.request, ...operation.responses].filter((p) => p).forEach((payloadable) => {
        var code
        if (payloadable.statusCode) code = payloadable.statusCode.value()

        payloadable.payloads.forEach((payload) => {
          let examples = payload.schema.examples
          let exampleName = `${method.toUpperCase()} ${path}${code ? " ("+code+")" : ""}`
          let exampleIdx = examples.findIndex((ex) => ex.name.value() == exampleName)
          if (exampleIdx < 0) return

          let [example] = examples.splice(exampleIdx, 1)
          payload.schema.withExamples(examples)

          example.withName(null)
          payload.withExamples([example])
        })
      })
    })
  })
}

function recurseProperties(shape, f) {
  shape.properties?.forEach((prop) => {
    if (prop.range.properties) {
      recurseProperties(prop.range, f)
    }

    f(prop)
  })
}

function recursiveHoistProperties(resolved, shape) {
  recurseProperties(shape, (prop) => {
    var range = util.itselfOrTraverseLink(prop.range)

    if (isCommon(range)) {
      prop.withRange(hoistType(resolved, range))
    }
  })
}

function hoistRecursiveEndPointProperties(resolved) {
  resolved
    .findByType("http://a.ml/vocabularies/apiContract#Payload")
    .forEach(payload => {
      recursiveHoistProperties(resolved, payload.schema)
    })
}

function hoistCommonTypes(resolved) {
  resolved
    .findByType("http://a.ml/vocabularies/shapes#UnionShape")
    .filter((u) => u.anyOf.find(isCommon))
    .forEach((union) => {
      union.withAnyOf(union.anyOf.map((shape) => {
        if (isCommon(shape)) {
          return hoistType(resolved, shape)
        } else return shape
      }))
    })

  resolved
    .findByType("http://www.w3.org/ns/shacl#PropertyShape")
    .forEach((p) => {
      if (isCommon(p.range) || isCommonMaybe(p.range)) {
        p.withRange(hoistType(resolved, p.range))
      }
    })

  resolved
    .findByType("http://a.ml/vocabularies/shapes#ArrayShape")
    .filter((a) => a.items && isCommon(a.items))
    .forEach((array) => {
      array.withItems(hoistType(resolved, array.items))
    })

  resolved
    .findByType("http://a.ml/vocabularies/apiContract#Payload")
    .filter((p) => isCommon(p.schema))
    .forEach((payload) => payload.withSchema(hoistType(resolved, payload.schema)))

  hoistRecursiveEndPointProperties(resolved)
}

function isolateCommonProperties(_resolved) {
  const knownProperties = ["created_at", "updated_at", "name", "description", "description_html", "status"]

  Object.entries(hoistedShapes).forEach(([_name, shape]) => {
    let props = shape.properties
    if (!props) return

    shape.properties.forEach((prop, i) => {
      if (!knownProperties.includes(prop.name.value()) || !util.isLink(prop.range)) return
      let copied = prop.linkCopy(),
          copiedRange = prop.range.linkCopy()

      copiedRange.withAnd(prop.range.and)
      copiedRange.withDisplayName(prop.range.displayName.value())
      copiedRange.withDataType?.(prop.range.dataType.value())
      if (prop.name.value() === "created_at" || prop.name.value() === "updated_at")
        copiedRange.withFormat?.(prop.range.format.value())
      copiedRange.withAnyOf?.(prop.range.anyOf)

      copied.withName(prop.name.value())
      copied.withRange(copiedRange)
      copied.withMinCount(prop.minCount.value())

      props.splice(i, 1, copied)
    })

    shape.withProperties(props)
  })
}

function expandBadges(resolved, badges) {
  if (!badges) return

  const badgeDefinitions = util.findCustomDomainProperty(resolved.encodes, "core.badges")?.extension?.members

  if (!badgeDefinitions) return

  const expanded = new amf.ArrayNode()

  badges.extension.members.forEach(ref => {
    const name = ref.value.value(),
          defn = badgeDefinitions.find(m => m.properties.name.value.value() === name)

    expanded.addMember(defn)
  })

  badges.withExtension(expanded)

  return badges
}

function copyResourceTagsToMethods(resolved) {
  resolved.encodes.endPoints.forEach((endpoint) => {
    const tags = util.findCustomDomainProperty(endpoint, "core.tags"),
          badges = expandBadges(resolved, util.findCustomDomainProperty(endpoint, "core.badges"))

    if (!tags && !badges) return

    endpoint.operations.forEach((operation) =>
      operation.withCustomDomainProperties([tags, badges].filter(p => p).concat(operation.customDomainProperties))
    )
  })
}

function hoistDiscriminatorJunctions(resolved) {
  resolved
  .findByType("http://a.ml/vocabularies/shapes#UnionShape")
  .filter(isDiscriminatorJunction)
  .forEach((union) => {
    var discriminator

    var mapping = new amf.ObjectNode()

    union.anyOf.forEach((t) => {
      var subtype = t.and[0]?.linkTarget;
      if (!subtype) return

      discriminator ??= subtype.discriminator.value()
      var value = subtype.discriminatorValue.value()

      subtype.discriminator.remove()
      subtype.discriminatorValue.remove()
      subtype.withCustomDomainProperties(
        subtype.customDomainProperties.filter((p) => p.name.value() == "core.fieldDescriptions")
      )

      mapping.addProperty(value, new amf.ScalarNode(`#/components/schemas/${subtype.name.value()}`, "string"))
    })

    var junction = getDiscriminatorJunction(union)

    var extension = new amf.ObjectNode()
    extension.addProperty("propertyName", new amf.ScalarNode(discriminator, "string"))
    extension.addProperty("mapping", mapping)
    junction.withExtension(extension)
  })
}

function mergeResourceSpecBindIdsToResponses(resolved) {
  resolved.encodes.endPoints.forEach((endPoint) => {
    var bindIds = endPoint.customDomainProperties.find((prop) => prop.name.value() == "specs.bindIds")
    if (!bindIds) return

    endPoint.operations.forEach((operation) => {
      operation.responses.forEach((response) => {
        let rBindIds = response.customDomainProperties.find((prop) => prop.name.value() == "specs.bindIds")
        if (!rBindIds) {
          response.withCustomDomainProperties([bindIds].concat(response.customDomainProperties))
        } else {
          Object.entries(bindIds.extension.properties).forEach(([name, bind]) => {
            let rBindIdsExt = rBindIds.extension

            if (name in rBindIdsExt.properties) return

            rBindIdsExt.addProperty(name, bind)
          })
        }
      })
    })
  })
}

function maybeMergeResourceAnnotationToResponse(response, annotation, resourceAnnotation) {
  const responseAnnotation = util.findCustomDomainProperty(response, annotation)

  if (!responseAnnotation && resourceAnnotation) {
    response.withCustomDomainProperties([resourceAnnotation].concat(response.customDomainProperties))
  }
}

function mergeResourceSpecFactoryAnnotationsToResponses(resolved) {
  resolved.encodes.endPoints.forEach((endPoint) => {
    var factoryStrategy = util.findCustomDomainProperty(endPoint, "specs.factoryStrategy"),
        factoryName = util.findCustomDomainProperty(endPoint, "specs.factoryName"),
        contextualRequestBodies = util.findCustomDomainProperty(endPoint, "specs.contextualRequestBodies"),
        baseContext = util.findCustomDomainProperty(endPoint, "specs.baseContext")

    if (!factoryStrategy && !factoryName && !contextualRequestBodies && !baseContext) return

    endPoint.operations.forEach((operation) => {
      operation.responses.forEach((response) => {
        maybeMergeResourceAnnotationToResponse(response, "specs.factoryStrategy", factoryStrategy)
        maybeMergeResourceAnnotationToResponse(response, "specs.factoryName", factoryName)
        maybeMergeResourceAnnotationToResponse(response, "specs.contextualRequestBodies", contextualRequestBodies)
        maybeMergeResourceAnnotationToResponse(response, "specs.baseContext", baseContext)
      })
    })
  })
}

function normalizeFieldDescriptions(shape, fieldDescriptions) {
  let normalized

  if (fieldDescriptions.default && fieldDescriptions.default.$classData.name.match(/\.ObjectNode/)) {
    let descsForSpecificType = (fieldDescriptions[shape.name.value().split("::")[0]] || {}).properties || {}
    normalized = Object.assign({}, fieldDescriptions.default.properties, descsForSpecificType)
  } else normalized = fieldDescriptions

  for (let prop in normalized) {
    normalized[prop] = normalized[prop].value.value()
  }

  return normalized
}

function acceptsFieldDescription(property) {
  let customDomainProperties = property.range.customDomainProperties
  let overrideIdx = customDomainProperties.findIndex((prop) => prop.name.value() == "core.overrideFieldDescription")

  if (overrideIdx >= 0) {
    customDomainProperties.splice(overrideIdx, 1)
    property.range.withCustomDomainProperties(customDomainProperties)
  }

  return overrideIdx < 0 ? true : !property.description.value()
}

function moveFieldDescriptionsToProperties(resolved) {
  resolved
    .findByType("http://a.ml/vocabularies/shapes#Shape")
    .filter((s) => s.customDomainProperties.find((prop) => prop.name.value() == "core.fieldDescriptions"))
    .forEach((shape) => {
      let ext = shape.customDomainProperties.find((prop) => prop.name.value() == "core.fieldDescriptions").extension
      if (!ext) return
      let fieldDescriptions = normalizeFieldDescriptions(shape, ext.properties)
      shape.properties
        ?.forEach((property) => {
          if (acceptsFieldDescription(property)) {
            let fieldDescription = fieldDescriptions[property.name.value()]
            if (!fieldDescription) return

            property.withDescription(fieldDescription)
            property.range.withDescription(fieldDescription)
          }
        })

      shape.withCustomDomainProperties(shape.customDomainProperties
        .filter((prop) => prop.name.value() !== "core.fieldDescriptions")
      )
    })
}

function applyDelegableFieldFlags(_resolved) {
  Object.values(hoistedShapes).forEach(shape => {
    const delegableFields = util.findCustomDomainProperty(shape, "core.delegableFields")

    if (delegableFields) {
      delegableFields.extension.members.forEach(field => {
        const fieldName = field.value.value(),
              property = shape.properties.find(p => p.name == fieldName)

        const flag = new amf.DomainExtension()
        flag.withName("core.delegable")
        flag.withExtension(new amf.ScalarNode("", "http://www.w3.org/2001/XMLSchema#nil"))

        property.range.withCustomDomainProperties([flag])
      })

      shape.withCustomDomainProperties(shape.customDomainProperties
        .filter((prop) => prop.name.value() !== "core.delegableFields")
      )
    }
  })
}

function copyObjectDescriptionsToTags(resolved) {
  const tags = util.findCustomDomainProperty(resolved.encodes, "core.tags")
  if (!tags) return

  tags.extension.members.forEach((tag) => {
    let tagName = tag.properties.name.value.value(),
        modelName = util.toCamelCase(tagName),
        model = hoistedShapes[modelName]

    if (!model || tag.properties.description?.value?.value()) return

    tag.addProperty("description", new amf.ScalarNode(model.description.value(), "string"))
  })
}

function extendAnnotation(name, resolved, original) {
  const ext = util.findCustomDomainProperty(resolved.encodes, name),
        orig = util.findCustomDomainProperty(original.encodes, name),
        extension = new amf.ArrayNode()

  orig.extension.members.forEach(m => extension.addMember(m))
  ext.extension.members.forEach(m => extension.addMember(m))

  ext.withExtension(extension)
}

function extendTagAnnotations(resolved, parsed) {
  if (!parsed) return

  const original = parsed.references().find(r => r.encodes?.id?.endsWith("/web-api"))

  extendAnnotation("core.tags", resolved, original)
  extendAnnotation("core.tagGroups", resolved, original)
}

exports.postProcess = (resolved, parsed) => {
  extendTagAnnotations(resolved, parsed)
  hoistPayloadExamples(resolved)
  hoistCommonTypes(resolved)
  isolateCommonProperties(resolved)
  hoistDiscriminatorJunctions(resolved)
  copyResourceTagsToMethods(resolved)
  moveFieldDescriptionsToProperties(resolved)
  applyDelegableFieldFlags(resolved)
  mergeResourceSpecBindIdsToResponses(resolved)
  mergeResourceSpecFactoryAnnotationsToResponses(resolved)
  copyObjectDescriptionsToTags(resolved)
}
