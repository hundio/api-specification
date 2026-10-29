const amf = require("amf-client-js")
const util = require("./utilities")

class RequestSpecGenerator {
  constructor(resolved, tags, target) {
    this.tags = tags
    this.target = target || "state"
    this.resolved = resolved
    this.schemas = {}
    this.spec = undefined
    this.schemaClient = amf.RAMLConfiguration.RAML10().elementClient()
    this.basePath = new URL(resolved.encodes.servers[0].url.value()).pathname
    this.compileCommonJsonSchema()
  }

  generate() {
    this.spec = this.root(this.operations())
  }

  requestBindings(operation, response, requestBodyInfo) {
    if (!this.supportsRequestBody(operation)) {
      var query = response.customDomainProperties.find(d => d.name.value() == "specs.queryParams")?.extension?.value?.value()
      if (!query) return []

      return [`params = ${query}`]
    }

    var paramsBinding, headersBinding = 'headers["content-type"] = "application/json"'

    var requestBody = response.customDomainProperties.find(d => d.name.value() == "specs.requestBody")?.extension?.value?.value(),
        attributesStrategy = this.factoryAttributesStrategy(response),
        factoryName = this.factoryName(response)

    if (!requestBody) {
      paramsBinding = ""
    } else if (requestBody.startsWith("auto:")) {
      var [_, model, ...traits] = requestBody.split(":"),
          bindTraits = traits.length == 0 ? "" : `, ${traits.map(t => ":" + t).join(", ")}`
      paramsBinding = `params = ${attributesStrategy}(:${factoryName || model}${bindTraits})`
    } else {
      paramsBinding = `params = ${requestBody}`
    }

    if (paramsBinding) {
      if (requestBodyInfo.factory) {
        if (requestBodyInfo.mergePath) {
          paramsBinding += `.merge(${requestBodyInfo.mergePath[0]}: ${attributesStrategy}(:${requestBodyInfo.factory}, :${requestBodyInfo.trait}))`
        } else {
          paramsBinding += `.merge(${attributesStrategy}(:${requestBodyInfo.factory}, :${requestBodyInfo.trait}))`
        }
      }

      paramsBinding += ".to_json"
    }

    return [paramsBinding, paramsBinding && headersBinding]
  }

  requestOptions(_operation, params) {
    if (!params) return ", headers: headers"

    return ", params: params, headers: headers"
  }

  apiKeyBinding(response) {
    var permissionLevel = response.customDomainProperties.find(d => d.name.value() == "specs.apiKeyPermissionLevel")

    if (!permissionLevel) return ""

    permissionLevel = permissionLevel.extension.value.value()

    return `let(:api_key) { op_create :api_key, :${permissionLevel}, params: { user: api_key_user.id.to_s }${this.bindingContext()} }`
  }

  idBindings(response) {
    var bindIds = response.customDomainProperties.find(d => d.name.value() == "specs.bindIds"),
        factoryStrategy = this.factoryStrategy(response),
        factoryName = this.factoryName(response)

    if (!bindIds) return ""

    return Object.entries(bindIds.extension.properties).map(([model, id]) => {
      var bindName = `${model}_id`, bindValue, idValue = id.value.value()

      if (idValue == "auto" || idValue.startsWith("auto:")) {
        var traits = idValue.split(":").slice(1),
            bindTraits = traits.length == 0 ? "" : `, ${traits.map(t => ":" + t).join(", ")}`
        bindValue = `${factoryStrategy}(:${factoryName || model}${bindTraits}${this.bindingContext()}).id.to_s`
      } else {
        bindValue = `"${idValue}"`
      }

      return `let(:${bindName}) { ${bindValue} }`
    }).join("\n")
  }

  testCaseDescription(requestBodyInfo) {
    var description = "returns appropriate body and status code"

    if (requestBodyInfo.factory) {
      description += ` (request body: ${requestBodyInfo.factory}:${requestBodyInfo.trait})`
    }

    return description
  }

  testCaseFlags(requestBodyInfo) {
    var flags = ""

    if (requestBodyInfo.vcr) flags += ", vcr: true"

    return flags
  }

  responseTestCase(endPoint, operation, response, code, idBindings, bodyExpectation, requestBodyInfo = {}) {
    var config = response.customDomainProperties.find(c => c.name.value() === "specs.exhaustiveRequestBodies")?.extension?.properties
    if (!requestBodyInfo.factory && config?.excludeBaseCase?.value?.value()) return ""

    const bindings = this.requestBindings(operation, response, requestBodyInfo)

    return `
      it "${this.testCaseDescription(requestBodyInfo)}"${this.testCaseFlags(requestBodyInfo)} do
        ${bindings.join("\n")}
        ${this.authorizationHeaders(endPoint, response)}
        ${operation.method.value()} "${this.basePath}${this.endPointPath(endPoint, idBindings)}"${this.requestOptions(operation, bindings[0])}

        expect(response).to have_http_status(${code})
        ${bodyExpectation}
      end
    `
  }

  exhaustiveResponseTestCases(endPoint, operation, response, code, idBindings, bodyExpectation) {
    var config = response.customDomainProperties.find(c => c.name.value() === "specs.exhaustiveRequestBodies")?.extension?.properties
    if (!config) return ""

    var factory = config.factory.value.value(),
        mergePath = config.mergePath?.value?.value()?.split("."),
        vcrTraits = config.vcr?.members?.map(m => m.value.value()) || [],
        source = config.source.value.value().split("."),
        requestSchema = util.itselfOrTraverseLink(operation.request.payloads[0].schema)

    var shape = source.reduce((s, path) => {
      let pathProp = path ? s.properties.find(n => n.name.value() === path).range : s
      return util.itselfOrTraverseLink(pathProp)
    }, requestSchema);

    return shape.anyOf.flatMap((subshape) => {
      const subshapes = util.principalType(subshape) === "UnionShape" ?
        util.itselfOrTraverseLink(subshape).anyOf : [subshape]

      return subshapes.map(ss => {
        var trait = util.toSnakeCase(ss.displayName.value()),
        info = {factory: factory, trait: trait, mergePath: mergePath}

        if (vcrTraits.includes(trait)) info.vcr = true

        return this.responseTestCase(endPoint, operation, response, code, idBindings, bodyExpectation, info)
      })
    }).join("\n\n");
  }

  baseContextBinding(response) {
    var baseCtx = util.findCustomDomainProperty(response, "specs.baseContext")

    if (!baseCtx) return ""

    return `let(:context) { ${baseCtx.extension.value.value()} }`
  }

  contextualResponseTestCases(endPoint, operation, response, code, idBindings, bodyExpectation) {
    var ctxs = util.findCustomDomainProperty(response, "specs.contextualRequestBodies")?.extension?.members
    if (!ctxs) return ""

    return ctxs.map(ctxMember => {
      const ctx = ctxMember.value.value()

      return `
      context "when the context is a ${ctx.replace("@", "")}" do
        let(:context) { ${ctx} }

        ${this.responseTestCase(endPoint, operation, response, code, idBindings, bodyExpectation)}
      end
      `
    }).join("\n\n")
  }

  authorizationHeaders(endPoint, response) {
    const authStrategy =
      util.findCustomDomainProperty(response, "specs.authStrategy")?.extension?.value?.value() ||
      util.findCustomDomainProperty(endPoint, "specs.authStrategy")?.extension?.value?.value()

    if (authStrategy === "session") {
      return `
        headers["authorization"] = "Session"
        headers["cookie"] = "session_token=#{api_key_user.remember_token}"
        headers["sec-fetch-site"] = "same-origin"
      `
    } else return ""
  }

  beforeHook(endPointOrResponse) {
    var hook = util.findCustomDomainProperty(endPointOrResponse, "specs.beforeHook")

    if (!hook) return ""

    return `before { ${hook.extension.value.value()} }`
  }

  createModelsHook(response) {
    var createModels = response.customDomainProperties.find(d => d.name.value() == "specs.createModels")
    if (!createModels) return ""

    var strategy = this.factoryStrategy(response);
    if (!strategy) return ""

    var factoryName = this.factoryName(response);

    return Object.entries(createModels.extension.properties).map(([model, options]) => {
      var count = options.properties.count?.value?.value() ?? 3,
          traits = options.properties.traits?.value?.value()?.split(":") || [],
          traitsSection = traits.length == 0 ? "" : `, ${traits.map(t => ":" + t).join(", ")}`,
          factoryOptions = Object.entries(options.properties.options?.properties || {}),
          factoryOptionsSection = factoryOptions.length == 0 ? "" : `, ${factoryOptions.map(([opt, val]) => `${opt}: ${val.value.value()}`).join(", ")}`

      if (count <= 0) return ""

      return `before { ${strategy}_list :${factoryName || model}, ${count}${traitsSection}${factoryOptionsSection}${this.bindingContext()} }`
    }).join("\n")
  }

  vcrOptions(endPointOrResponse) {
    const vcr = util.findCustomDomainProperty(endPointOrResponse, "specs.vcr")

    if (!vcr) return ""

    if (vcr.extension.properties) {
      const props = vcr.extension.properties
      let opts = ""

      if (props.cassette_name) {
        opts += `cassette_name: "${props.cassette_name.value.value()}", `
      }

      if (props.record) {
        opts += `record: :${props.record.value.value()}, `
      }

      return `, vcr: { ${opts} }`
    } else {
      return ", vcr: true"
    }
  }

  responses(endPoint, operation) {
    return operation.responses.map((response) => {
      var code = response.statusCode.value()
      var bodyExpectation

      if (code == 204) {
        bodyExpectation = `expect(response.body).to be_empty`
      } else {
        var payload = response.payloads[0],
            schemaId = this.schemaId(payload.schema)

        this.schemas[schemaId] = this.dereferenceJsonSchemaRoot(this.relocateJsonSchemaReferences(this.toJsonSchema(payload.schema)), schemaId)

        bodyExpectation = `expect(response.body).to match_json_schema("state/api/v1/latest/${schemaId}")`
      }

      var idBindings = this.idBindings(response)

      return `
      context "${code} (${response.description.value().trim().replace(/\.$/, "")})"${this.vcrOptions(response)} do
        ${this.apiKeyBinding(response)}
        ${idBindings}
        ${this.baseContextBinding(response)}

        ${this.beforeHook(response)}
        ${this.createModelsHook(response)}

        ${this.responseTestCase(endPoint, operation, response, code, idBindings, bodyExpectation)}
        ${this.exhaustiveResponseTestCases(endPoint, operation, response, code, idBindings, bodyExpectation)}
        ${this.contextualResponseTestCases(endPoint, operation, response, code, idBindings, bodyExpectation)}
      end
      `
    }, "").join("\n\n")
  }

  operations() {
    return this.resolved.encodes.endPoints.map((endPoint) => {
      const resourceTags = util.findCustomDomainProperty(endPoint, "core.tags")?.extension?.members || []

      if (!this.isTagEnabled(resourceTags)) return ""

      return endPoint.operations.map((operation) => {
        return `
        describe "${operation.method.value().toUpperCase()} ${this.basePath}${endPoint.path.value()}"${(resourceTags[0] ?? "") && `, resource: "${resourceTags[0].value.value()}"`}${this.vcrOptions(endPoint)} do
          ${this.beforeHook(endPoint)}
          ${this.responses(endPoint, operation)}
        end
        `
      }).join("\n\n")
    }).join("\n\n")
  }

  root(content) {
    return `
    require "rails_helper"

    RSpec.describe "${this.basePath} (version: latest)", :timeline_simulation do
      before(${this.target === "website" ? ":context" : ":example"}) { DatabaseCleaner.clean }
      ${this.rootBeforeHook()}

      let(:api_key_user) { op_create :user, :admin${this.bindingContext()} }
      let(:api_key) { op_create :api_key, :write, params: { user: api_key_user.id.to_s }${this.bindingContext()} }

      let(:headers) { { accept: "application/hal+json;variant=compact", authorization: "Bearer #{api_key.token}" } }

      ${this.rootContextBindings()}

      ${content}
    end
    `
  }

  rootBeforeHook() {
    if (this.target !== "website") return ""

    return `
    before(:context) do
      @client = VCR.use_cassette("op_create/client") { op_create :client }
      @primary_status_page = @client.status_pages.first
      @secondary_status_page = op_create :status_page, client: @client
    end
    `
  }

  rootContextBindings() {
    if (this.target !== "website") return ""

    return `
    let(:context) { @primary_status_page }
    let(:context_host) { "#{context.domain}.hund.localhost" }

    before { host! context_host }
    `
  }

  schemaId(schema) {
    return schema.id
      .split("#")[1]
      .replace(/\//g, ".")
      .replace(/^\./, "")
      .replace(/%/g, "_")
  }

  isTagEnabled(tags) {
    if (!this.tags) return true

    return tags.some(tag => this.tags.includes(tag.value.value()))
  }

  bindingContext() {
    if (this.target === "website") return ", client: @client"

    return ""
  }

  supportsRequestBody(operation) {
    return ["post", "put", "patch", "delete"].includes(operation.method.value())
  }

  endPointPath(endPoint, upgradeInterpolations) {
    var path = endPoint.path.value()

    return upgradeInterpolations ? path.replace(/\{[A-Za-z0-9_]+\}/g, "#$&") : path
  }

  factoryStrategy(response) {
    var prop = util.findCustomDomainProperty(response, "specs.factoryStrategy"),
        value = prop?.extension?.value?.value()

    if (value === "null") return null
    return value || "op_create"
  }

  factoryName(response) {
    var prop = util.findCustomDomainProperty(response, "specs.factoryName"),
        value = prop?.extension?.value?.value()

    return value
  }

  factoryAttributesStrategy(response) {
    const strategy = this.factoryStrategy(response)

    if (!strategy) return null

    return strategy.startsWith("op_") ? "op_attributes_for" : "attributes_for"
  }

  compileCommonJsonSchema() {
    var commonShapes = this.resolved.declares.
      filter(d => d.graph().types().includes("http://a.ml/vocabularies/shapes#AnyShape"))

    var commonSchema = {
      "id": "file:/state/api/v1/latest/common.json#",
      "$schema": "http://json-schema.org/draft-04/schema#",
      "definitions": {}
    }

    commonShapes.forEach((shape) => {
      var schema = JSON.parse(this.toJsonSchema(shape)),
          def = schema.$ref.match(/#\/definitions\/(.+)/)[1]

      commonSchema.definitions[shape.name.value()] = schema.definitions[def]
    })

    this.schemas.common = JSON.stringify(commonSchema, null, 2)
  }

  relocateJsonSchemaReferences(jsonSchema) {
    return jsonSchema.replace(/(?<!"\$schema": "http:\/\/json-schema\.org\/draft-04\/schema#",\s*)("\$ref": ")(#)/g, "$1file:/state/api/v1/latest/common.json$2")
  }

  dereferenceJsonSchemaRoot(jsonSchema, schemaId) {
    var schema = JSON.parse(jsonSchema)
    schema.id = `file:/state/api/v1/latest/${schemaId}.json#`
    if (schema["$ref"]) {
      let entries = Object.entries(schema.definitions)
      if (entries.length > 1) console.warn(`WARN: ${schemaId} contains multiple definitions`)

      let deref = entries[0][1]
      Object.assign(schema, deref)
      delete schema["$ref"]
      delete schema.definitions
    }
    return JSON.stringify(schema, null, 2)
  }

  toJsonSchema(shape) {
    return this.schemaClient.buildJsonSchema(shape)
  }
}

exports.RequestSpecGenerator = RequestSpecGenerator
