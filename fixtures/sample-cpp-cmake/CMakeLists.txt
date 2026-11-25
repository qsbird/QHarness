cmake_minimum_required(VERSION 3.20)
project(qharness_sample_cpp LANGUAGES CXX)

set(CMAKE_CXX_STANDARD 20)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(CMAKE_CXX_EXTENSIONS OFF)

add_library(calc_lib STATIC
  src/calculator.cpp
)
target_include_directories(calc_lib PUBLIC
  ${CMAKE_CURRENT_SOURCE_DIR}/src
  ${CMAKE_CURRENT_SOURCE_DIR}/include
  ${CMAKE_CURRENT_SOURCE_DIR}/third_party
)

add_executable(calc_app
  src/main.cpp
)
target_link_libraries(calc_app PRIVATE calc_lib)

enable_testing()
add_executable(test_calculator
  tests/test_calculator.cpp
)
target_link_libraries(test_calculator PRIVATE calc_lib)
add_test(NAME calc_tests COMMAND test_calculator)
