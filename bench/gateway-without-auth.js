'use strict'

const Fastify = require('fastify')
const mercuriusGateway = require('@mercuriusjs/gateway')

const app = Fastify()

app.register(mercuriusGateway, {
  gateway: {
    services: [{
      name: 'user',
      url: 'http://127.0.0.1:3001/graphql'
    }, {
      name: 'post',
      url: 'http://127.0.0.1:3002/graphql'
    }]
  },
  graphiql: false,
  jit: 1
})

app.listen({ port: 3000 })
