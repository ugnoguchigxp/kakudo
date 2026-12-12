from kakudo.project_store import data_directory


STORAGE_DIR = data_directory() / "tabulens"
UPLOAD_DIR = STORAGE_DIR / "uploads"
CASE_TABLE_DIR = STORAGE_DIR / "case-tables"
RESULT_DIR = STORAGE_DIR / "results"
