// Default verification may use local HTTP contracts, only loopback transport.
import { localFixtureFetch } from './local-fetch';
globalThis.fetch = localFixtureFetch(globalThis.fetch);
