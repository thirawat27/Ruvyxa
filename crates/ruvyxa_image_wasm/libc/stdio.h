#pragma once
// Only libwebp's animation encoder prints, and nothing here calls it.
#define stderr 0
#define fprintf(...) ((void)0)
#define snprintf(...) (0)
