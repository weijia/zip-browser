import { runStoreContract } from './store-contract.mjs';
import { createTempStore } from './helpers/temp-store.mjs';

runStoreContract('temp-store', () => createTempStore());