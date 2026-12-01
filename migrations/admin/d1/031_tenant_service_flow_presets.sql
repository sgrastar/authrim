-- Pinned service-flow configuration for durable tenant creation; independent of clone payloads.
ALTER TABLE tenant_provisioning_operations ADD COLUMN service_flows_json TEXT
  CHECK (service_flows_json IS NULL OR json_valid(service_flows_json));
