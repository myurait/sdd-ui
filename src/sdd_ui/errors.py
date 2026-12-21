class LedgerError(Exception):
    """コマンドを実行できなかったことを表す。メッセージは利用者にそのまま見せる。"""
