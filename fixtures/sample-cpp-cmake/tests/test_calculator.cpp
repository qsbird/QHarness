#include <iostream>

#include "abi/version.h"
#include "calculator.h"

namespace {

int fail(const char* expr) {
  std::cerr << "Assertion failed: " << expr << "\n";
  return 1;
}

}  // namespace

int main() {
  qsample::Calculator calc;
  if (QHARNESS_SAMPLE_ABI_VERSION != 1) return fail("QHARNESS_SAMPLE_ABI_VERSION == 1");
  if (calc.add(2, 3) != 5) return fail("calc.add(2, 3) == 5");
  if (calc.sub(7, 4) != 3) return fail("calc.sub(7, 4) == 3");
  if (calc.scaled_add(2, 3) != 50) return fail("calc.scaled_add(2, 3) == 50");
  std::cout << "All calculator tests passed.\n";
  return 0;
}
