#!/usr/bin/env python3
"""Check the durable receipt for one exact App iOS upload."""

import importlib.util
import json
import os
import sys
from pathlib import Path

spec = importlib.util.spec_from_file_location('ios_delivery', Path(__file__).with_name('record-ios-delivery.py'))
delivery = importlib.util.module_from_spec(spec)
spec.loader.exec_module(delivery)


def main():
    complete = delivery.receipt(os.environ.get('CI_BUILD_NUMBER'), os.environ.get('MOBILE_MOBILE_ENV'),
                                os.environ.get('MOBILE_IPA_SHA256'), os.environ.get('MOBILE_SOURCE_SHA'),
                                os.environ.get('MOBILE_RUN_ID'), os.environ.get('MOBILE_GCS_ACCESS_TOKEN'))
    print(json.dumps({'complete': complete}))


if __name__ == '__main__':
    try:
        main()
    except (OSError, ValueError, TypeError, KeyError) as error:
        print(f'App iOS delivery receipt check failed: {error}', file=sys.stderr)
        raise SystemExit(1) from None
