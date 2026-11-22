=======================
ACRN Scenario Datasheet
=======================

Hardware Resource Allocation
############################

Physical CPUs
*************

+----------------------+-+-+-+-+
|                      |0|1|2|3|
+======================+=+=+=+=+
|<VM 0 ACRN_Service_VM>|*|*|*|*|
+----------------------+-+-+-+-+
|<VM 1 POST_STD_VM1>   | |*| | |
+----------------------+-+-+-+-+

Shared Cache
************

Level-2 Cache
=============

Level-2 caches are local on all physical CPUs.

Inter-VM Connections
####################

Virtual UARTs
*************

The table below summarizes the virtual UART connections in the system.

+------------------+----------------------+--------------------+
|vUART Connection  |<VM 0 ACRN_Service_VM>|<VM 1 POST_STD_VM1> |
+==================+======================+====================+
|vUART connection 1|legacy 0x2F8 00:10.0  |legacy 0x2F8 00:10.0|
+------------------+----------------------+--------------------+

Shared Memory
*************

The table below summarizes topology of shared memory in the system.

+-------------------+----------------------+-------------------+
|Shared Memory Block|<VM 0 ACRN_Service_VM>|<VM 1 POST_STD_VM1>|
+===================+======================+===================+
+-------------------+----------------------+-------------------+

<VM 0 ACRN_Service_VM>
######################

Basic Information
*****************

+------------------+-------------+
|Parameter         |Configuration|
+==================+=============+
|Amount of L3 Cache|0 MB         |
+------------------+-------------+
|Load Order        |SERVICE_VM   |
+------------------+-------------+
|Number of vCPUs   |4            |
+------------------+-------------+
|Ammount of RAM    | MB          |
+------------------+-------------+

PCI Devices
***********

+---------+-------------------------------+
|Parameter|Configuration                  |
+=========+===============================+
|00:10.0  |vUART connection 1 legacy 0x2F8|
+---------+-------------------------------+

Fixed I/O Addresses
*******************

+-----------+--------------------+
|I/O Address|Function Description|
+===========+====================+
|0x2F8      |Virtual UART        |
+-----------+--------------------+

<VM 1 POST_STD_VM1>
###################

Basic Information
*****************

+------------------+----------------+
|Parameter         |Configuration   |
+==================+================+
|Amount of L3 Cache|0 MB            |
+------------------+----------------+
|Load Order        |POST_LAUNCHED_VM|
+------------------+----------------+
|Number of vCPUs   |1               |
+------------------+----------------+
|Ammount of RAM    | MB             |
+------------------+----------------+

PCI Devices
***********

+---------+-------------------------------+
|Parameter|Configuration                  |
+=========+===============================+
|00:10.0  |vUART connection 1 legacy 0x2F8|
+---------+-------------------------------+

Fixed I/O Addresses
*******************

+-----------+--------------------+
|I/O Address|Function Description|
+===========+====================+
|0x2F8      |Virtual UART        |
+-----------+--------------------+

