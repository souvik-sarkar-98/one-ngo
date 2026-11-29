REVOKE CONNECT ON DATABASE onengo_prod  FROM PUBLIC;
REVOKE CONNECT ON DATABASE onengo_stage FROM PUBLIC;

GRANT CONNECT ON DATABASE onengo_prod  TO ngo_main_system_login,
ngo_main_runtime_login,
ngo_operator_login,
ngo_operator_runtime_login;

GRANT CONNECT ON DATABASE onengo_stage  TO ngo_main_system_stage_login,
ngo_main_runtime_stage_login,
ngo_operator_stage_login,
ngo_operator_runtime_stage_login;