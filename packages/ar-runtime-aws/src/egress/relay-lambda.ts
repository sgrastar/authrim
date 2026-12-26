/** Lambda entry of the relay outside the VPC (deploy/egress-relay.yaml). */
import { createEgressRelayHandler } from './relay-handler';

export const handler = createEgressRelayHandler();
