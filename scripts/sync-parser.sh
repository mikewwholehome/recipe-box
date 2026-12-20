#!/bin/sh
# Copy the shared recipe parser into the Edge Function folder.
cd "$(dirname "$0")/.." && cp web/recipe-parser.js supabase/functions/import-recipe/recipe-parser.js
