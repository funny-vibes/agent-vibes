/**
 * Stub module that replaces @nestjs/swagger in SEA builds.
 *
 * All Swagger decorators become no-op identity functions,
 * so controllers compile without errors but produce no docs.
 */

// No-op decorator factory that works safely on classes, methods, and properties.
// Returning `target` for a method decorator would overwrite `descriptor` in
// Reflect.decorate and break subsequent decorators (e.g. @UseGuards).
const noop = () => (_target, _key, descriptor) =>
  descriptor !== undefined
    ? descriptor
    : _key === undefined
      ? _target
      : undefined

// Common Swagger decorator exports (all no-ops)
module.exports = {
  // Class or method decorators
  ApiTags: noop,
  ApiBearerAuth: noop,
  ApiSecurity: noop,
  ApiExcludeController: noop,

  // Method decorators
  ApiOperation: noop,
  ApiResponse: noop,
  ApiOkResponse: noop,
  ApiCreatedResponse: noop,
  ApiBadRequestResponse: noop,
  ApiUnauthorizedResponse: noop,
  ApiForbiddenResponse: noop,
  ApiNotFoundResponse: noop,
  ApiConflictResponse: noop,
  ApiInternalServerErrorResponse: noop,
  ApiProduces: noop,
  ApiConsumes: noop,
  ApiBody: noop,
  ApiQuery: noop,
  ApiParam: noop,
  ApiHeader: noop,
  ApiExcludeEndpoint: noop,

  // Property decorators
  ApiProperty: noop,
  ApiPropertyOptional: noop,
  ApiHideProperty: noop,

  // Swagger setup (no-op in SEA)
  DocumentBuilder: class {
    setTitle() {
      return this
    }
    setDescription() {
      return this
    }
    setVersion() {
      return this
    }
    addApiKey() {
      return this
    }
    addBearerAuth() {
      return this
    }
    addTag() {
      return this
    }
    build() {
      return {}
    }
  },
  SwaggerModule: {
    createDocument: () => ({}),
    setup: () => {},
  },
}
