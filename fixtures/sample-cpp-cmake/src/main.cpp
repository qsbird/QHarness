#include <iostream>

#include "abi/version.h"
#include "calculator.h"

int main() {
  qsample::Calculator calc;
  std::cout << "ABI v" << QHARNESS_SAMPLE_ABI_VERSION
            << " add(2,3)=" << calc.add(2, 3)
            << " scaled_add(2,3)=" << calc.scaled_add(2, 3) << "\n";
  return 0;
}
