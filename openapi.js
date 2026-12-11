module.exports = {
  openapi: '3.0.3',
  info: {
    title: 'Planck AI API',
    version: '1.0.0',
    description:
      'Interactive REST API documentation for Planck AI. Note: WebSocket endpoints (/ws, telecom audio streams) are not testable via Swagger UI.'
  },
  servers: [
    { url: 'http://localhost:3000', description: 'Local development server' }
  ],
  components: {
    securitySchemes: {
      bearerAuth: {
        type: 'http',
        scheme: 'bearer',
        bearerFormat: 'JWT'
      },
      cookieAuth: {
        type: 'apiKey',
        in: 'cookie',
        name: 'auth_token'
      }
    }
  },
  security: [{ bearerAuth: [] }, { cookieAuth: [] }],
  tags: [
    { name: 'Health', description: 'Server health & status' },
    { name: 'Auth', description: 'Authentication & session endpoints' },
    { name: 'User & Context', description: 'Profile, resume & interview context' },
    { name: 'AI & Code', description: 'Real-time AI & code solving' },
    { name: 'Subscription', description: 'Plans, checkout & billing' },
    { name: 'Telecom', description: 'Voice & Twilio endpoints' }
  ],
  paths: {
    '/healthz': {
      get: {
        tags: ['Health'],
        summary: 'Health check',
        security: [],
        responses: { 200: { description: 'OK' } }
      }
    },
    '/api/status': {
      get: {
        tags: ['Health'],
        summary: 'Get server status',
        security: [],
        responses: { 200: { description: 'Status payload' } }
      }
    },
    '/api/auth/login': {
      post: {
        tags: ['Auth'],
        summary: 'Email/password login',
        security: [],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['email', 'password'],
                properties: {
                  email: { type: 'string', format: 'email' },
                  password: { type: 'string' }
                }
              }
            }
          }
        },
        responses: {
          200: { description: 'Authenticated' },
          401: { description: 'Invalid credentials' }
        }
      }
    },
    '/api/auth/me': {
      get: {
        tags: ['Auth'],
        summary: 'Get current authenticated user',
        responses: {
          200: { description: 'User profile' },
          401: { description: 'Unauthorized' }
        }
      }
    },
    '/api/auth/logout': {
      post: {
        tags: ['Auth'],
        summary: 'Log out current session',
        responses: { 200: { description: 'Logged out' } }
      }
    },
    '/api/auth/refresh': {
      post: {
        tags: ['Auth'],
        summary: 'Refresh auth token',
        responses: { 200: { description: 'Refreshed' } }
      }
    },
    '/api/context': {
      get: {
        tags: ['User & Context'],
        summary: 'Get user interview/resume context',
        responses: { 200: { description: 'Context object' } }
      },
      post: {
        tags: ['User & Context'],
        summary: 'Save user interview/resume context',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                additionalProperties: true
              }
            }
          }
        },
        responses: { 200: { description: 'Saved' } }
      }
    },
    '/api/user/phone-status': {
      get: {
        tags: ['User & Context'],
        summary: 'Check phone verification status',
        responses: { 200: { description: 'Phone status' } }
      }
    },
    '/api/code/solve': {
      post: {
        tags: ['AI & Code'],
        summary: 'Solve coding problem / screenshot',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                properties: {
                  prompt: { type: 'string' },
                  language: { type: 'string' },
                  image: { type: 'string', description: 'Optional base64 image' }
                }
              }
            }
          }
        },
        responses: { 200: { description: 'Solution' } }
      }
    },
    '/api/deepgram/token': {
      get: {
        tags: ['AI & Code'],
        summary: 'Get short-lived Deepgram token (paid subscribers)',
        responses: {
          200: { description: 'Token' },
          403: { description: 'Subscription required' }
        }
      }
    },
    '/api/subscription/plans': {
      get: {
        tags: ['Subscription'],
        summary: 'List subscription plans',
        security: [],
        responses: { 200: { description: 'Plans list' } }
      }
    },
    '/api/subscription/checkout': {
      post: {
        tags: ['Subscription'],
        summary: 'Create checkout session',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                properties: {
                  planId: { type: 'string' }
                }
              }
            }
          }
        },
        responses: { 200: { description: 'Checkout URL' } }
      }
    },
    '/api/telecom/config': {
      get: {
        tags: ['Telecom'],
        summary: 'Get telecom configuration',
        responses: { 200: { description: 'Telecom config' } }
      }
    }
  }
};
