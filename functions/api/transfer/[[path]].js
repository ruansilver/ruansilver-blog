import { transferGateway } from '../../../server/transfer/gateway.mjs';

export const onRequest = ({ request, env }) => transferGateway(request, env);
