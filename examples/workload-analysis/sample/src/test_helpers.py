def test_keeps_test_code_out_of_the_scan():
    cursor.execute("DELETE FROM fixture")
