// Defense in depth for the offline driver. Run inside a network-isolated worker.
'use strict';
const deny = () => { throw new Error('Offline replay only'); };
require('node:net').Socket.prototype.connect = deny;
require('node:net').Server.prototype.listen = deny;
require('node:dgram').createSocket = deny;
globalThis.fetch = deny;
