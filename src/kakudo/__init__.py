"""Record the assumptions behind a decision, compare options, and recheck decisions when estimates change.

The package has three kinds of modules.

Shared decision core, used by every workflow:
    ``ledger``, ``ledger_measurement``  assumption ledger: facts, estimates, open questions, decisions
    ``mapping``, ``design*``, ``comparison*``  interface mapping, solving, ranking, break-even reports
    ``constraint_repair``  conflicting requirements and the cheapest permitted changes
    ``project_store``, ``project_files``, ``project_cli``  local records shared by the workflows

Domain workflows, built on the core:
    software development  ``effort``, ``rfp``, ``integration``, ``test_optimization``, ``project_value``, ``poc``
    manufacturing and logistics  ``manufacturing_logistics``, ``reconciliation``, ``workflow_periodicity``
    data analysis and estimation methods  ``tabular_prediction``, ``tabulens``, ``problem`` (open-ended business problems)

Access from other tools:
    ``mcp``  MCP server for agents; ``demo_server``  the local browser demos
"""
