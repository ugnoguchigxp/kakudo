"""Read-only MCP catalog for the recorded PoC knowledge base."""

from mcp import types

from kakudo.poc.contracts import PocResult, PocStats, SearchPoc

POC_TOOLS = {
    "kakudo_poc_search": (SearchPoc, PocResult,
                          "Find past PoC verifications by problem, approach, result, or judgment. "
                          "Returns source references and differences from the supplied conditions. "
                          "Use hybrid mode for paraphrases when local Ruri models are available."),
    "kakudo_poc_stats": (PocStats, PocResult,
                         "Calculate verification time, delivery time, or post-PoC production pass rates over "
                         "comparable cases. Includes denominators, untracked outcomes, and source references."),
}

POC_ANNOTATIONS = {
    name: types.ToolAnnotations(readOnlyHint=True, destructiveHint=False, idempotentHint=True, openWorldHint=False)
    for name in POC_TOOLS
}
